#!/usr/bin/env node
/**
 * build_scene_draft.js — コリジョン（.hmap.json）から point_cloud.json の「下書き」を自動で作る
 *
 * 管理ツールで手作業していた 初期視点・テレポート・手動コリジョン箱 の候補を、歩ける範囲の形から推定する。
 * 出力は point_cloud.json と同じ形式なので、admin.html で物件を開けばそのまま編集画面に読み込まれる。
 * 人がやるのは「名前を付ける」「360度画像を選ぶ」「要らない候補を消す」だけにするのが狙い。
 *
 * 推定する内容:
 *   initialCamera  いちばん広い部屋の、壁からいちばん離れた場所。向きは奥までいちばん見通せる方向
 *   teleports      ・部屋ごとに 1 つ（menuOnly: 場所一覧メニュー用）
 *                  ・壁に囲まれていて中が撮れていない小部屋（トイレ・風呂など）ごとに 1 つ
 *                    （destinationUrl は空。管理ツールで 360度画像を選ぶ）
 *   colliderBoxes  2 つの部屋の境目が狭く、床の高さが 8cm 以上違うところ（窓・ガラス戸の外＝ベランダなど）
 *                  に、境目をふさぐ箱を 1 つ置く
 *   自動で作った項目は label が「【自動】」で始まり、draft: true が付く（serve.js のアップロード時に警告が出る）
 *
 * 使い方:
 *   node tools/build_scene_draft.js <point_cloud.hmap.json | 物件フォルダ> [-o 出力.json] [-w] [-q]
 *     -o  出力先。既定は同じ場所の <基準名>.json。ただし既にあれば <基準名>.draft.json に書く
 *         （手で作った設定を上書きしないため）
 *     -w  -o 省略時でも <基準名>.json を上書きする
 *     -q  結果の要約を表示しない
 *
 * 前提: .hmap.json は vox 入り（vr-naiken-hmap-v3 以降、build_collider.js / admin の「コリジョン生成」の出力）。
 *       歩ける範囲は tools/collider_reach.js と同じく src/collider.js の衝突解決をそのまま使って求める。
 */
'use strict';
var fs = require('fs'), path = require('path'), vm = require('vm');

// ---------------------------------------------------------------- 引数
function usage(msg) {
    if (msg) console.error(msg);
    console.error('使い方: node tools/build_scene_draft.js <point_cloud.hmap.json | 物件フォルダ> [-o out.json] [-w] [-q]');
    process.exit(2);
}
var opt = { target: null, out: null, overwrite: false, quiet: false };
(function (argv) {
    for (var i = 0; i < argv.length; i++) {
        var v = argv[i];
        if (v === '-o' || v === '--out')            opt.out = argv[++i];
        else if (v === '-w' || v === '--overwrite') opt.overwrite = true;
        else if (v === '-q' || v === '--quiet')     opt.quiet = true;
        else if (v === '-h' || v === '--help')      usage();
        else if (v[0] === '-')                      usage('不明なオプション: ' + v);
        else if (!opt.target)                       opt.target = v;
        else                                        usage('引数が多すぎます');
    }
    if (!opt.target) usage();
}(process.argv.slice(2)));

function findHmap(target) {
    if (!fs.existsSync(target)) { console.error('見つかりません: ' + target); process.exit(1); }
    if (fs.statSync(target).isFile()) return target;
    var c = fs.readdirSync(target).filter(function (f) { return /\.hmap\.json$/i.test(f); }).sort();
    if (c.length === 0) { console.error('.hmap.json が見つかりません: ' + target); process.exit(1); }
    if (c.length > 1) { console.error('.hmap.json が複数あります。ファイルを指定してください:\n  ' + c.join('\n  ')); process.exit(1); }
    return path.join(target, c[0]);
}
var hmapPath = findHmap(opt.target);
var baseName = path.basename(hmapPath).replace(/\.hmap\.json$/i, '');
var sceneJsonPath = path.join(path.dirname(hmapPath), baseName + '.json');
var outPath = opt.out || (fs.existsSync(sceneJsonPath) && !opt.overwrite
    ? path.join(path.dirname(hmapPath), baseName + '.draft.json') : sceneJsonPath);

// ---------------------------------------------------------------- 調整値
var STEP        = 0.10;   // 歩ける範囲の格子 (m)
var EYE         = 1.6;    // 目線の高さ (m)
var CORE_DIST   = 0.42;   // 壁からこれ以上離れたところを「部屋の芯」とみなす (m)。扉の半分の幅より少し小さい値
var CORE_MIN_M2 = 0.6;    // これより小さい芯は部屋として数えない (m²)
var WALL_OCC    = 0.12;   // 腰〜頭の高さで、この割合以上ボクセルが埋まっている柱を壁とみなす
var CLOSET_MIN  = 0.5;    // 未撮影の小部屋の最小面積 (m²)
var GLASS_STEP  = 0.08;   // 隣の部屋と床の高さがこれ以上違えば、境目を窓・ガラス戸とみなす (m)
var BOX_HEIGHT  = 2.2;    // ガラス用の箱の高さ (m)
var TP_RADIUS   = 1.2;    // テレポートの半径（teleport.js の既定値と同じ）
var MARK        = '【自動】';

// ---------------------------------------------------------------- src/collider.js を Node で読む（collider_reach.js と同じ要領）
globalThis.window = globalThis;
globalThis.atob = globalThis.atob || function (s) { return Buffer.from(s, 'base64').toString('binary'); };
globalThis.btoa = globalThis.btoa || function (s) { return Buffer.from(s, 'binary').toString('base64'); };
function Vec3(x, y, z) { this.x = x || 0; this.y = y || 0; this.z = z || 0; }
Vec3.prototype.set = function (x, y, z) { this.x = x; this.y = y; this.z = z; return this; };
Vec3.prototype.copy = function (v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; };
Vec3.prototype.clone = function () { return new Vec3(this.x, this.y, this.z); };
globalThis.pc = { Vec3: Vec3 };
var colliderFile = path.join(__dirname, '..', 'src', 'collider.js');
var origLog = console.log;
console.log = function () {};
vm.runInThisContext(fs.readFileSync(colliderFile, 'utf8'), { filename: colliderFile });
var Collider = globalThis.Collider;

var data = JSON.parse(fs.readFileSync(hmapPath, 'utf8'));
if (!data.vox) { console.error('この .hmap.json には vox がありません。コリジョンを作り直してください: ' + hmapPath); process.exit(1); }
var G = data.grid, G2 = G * G, b = data.bounds, vw = b.sx / G, vh = b.sy / G, vd = b.sz / G;
var vox = Buffer.from(data.vox, 'base64');
function occ(vx, vy, vz) { var j = vx + vy * G + vz * G2; return (vox[j >> 3] >> (j & 7)) & 1; }

// ---------------------------------------------------------------- 格子の小道具
function edt(mask, W, H) {
    // 各セルから「mask の外」までの距離（セル単位、ユークリッド）。2 パスの最近傍伝播で近似
    var INF = 1e9, ox = new Int32Array(W * H), oz = new Int32Array(W * H), d = new Float64Array(W * H);
    for (var i = 0; i < W * H; i++) { if (mask[i]) { d[i] = INF; ox[i] = -1; } else { d[i] = 0; ox[i] = i % W; oz[i] = (i / W) | 0; } }
    function relax(x, z, nx, nz) {
        if (nx < 0 || nz < 0 || nx >= W || nz >= H) {
            // 格子の外は mask の外として扱う
            var dd = Math.hypot(x - nx, z - nz), i0 = x + z * W;
            if (dd < d[i0]) { d[i0] = dd; ox[i0] = nx; oz[i0] = nz; }
            return;
        }
        var j = nx + nz * W; if (d[j] >= INF) return;
        var k = x + z * W, e = Math.hypot(x - ox[j], z - oz[j]);
        if (e < d[k]) { d[k] = e; ox[k] = ox[j]; oz[k] = oz[j]; }
    }
    for (var pass = 0; pass < 2; pass++) {
        for (var z = 0; z < H; z++) for (var x = 0; x < W; x++) if (mask[x + z * W]) {
            relax(x, z, x - 1, z); relax(x, z, x, z - 1); relax(x, z, x - 1, z - 1); relax(x, z, x + 1, z - 1);
        }
        for (var z2 = H - 1; z2 >= 0; z2--) for (var x2 = W - 1; x2 >= 0; x2--) if (mask[x2 + z2 * W]) {
            relax(x2, z2, x2 + 1, z2); relax(x2, z2, x2, z2 + 1); relax(x2, z2, x2 + 1, z2 + 1); relax(x2, z2, x2 - 1, z2 + 1);
        }
    }
    return d;
}
function label(mask, W, H, diag) {
    var lab = new Int32Array(W * H), n = 0, q = [];
    var nb = diag ? [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]] : [[1,0],[-1,0],[0,1],[0,-1]];
    for (var i = 0; i < W * H; i++) {
        if (!mask[i] || lab[i]) continue;
        lab[i] = ++n; q.length = 0; q.push(i);
        for (var h = 0; h < q.length; h++) {
            var c = q[h], x = c % W, z = (c / W) | 0;
            for (var k = 0; k < nb.length; k++) {
                var nx = x + nb[k][0], nz = z + nb[k][1];
                if (nx < 0 || nz < 0 || nx >= W || nz >= H) continue;
                var j = nx + nz * W; if (mask[j] && !lab[j]) { lab[j] = n; q.push(j); }
            }
        }
    }
    return { lab: lab, n: n };
}
function dilate(mask, W, H, iters) {   // 4 近傍で iters 回
    var cur = mask;
    for (var it = 0; it < iters; it++) {
        var nx = new Uint8Array(W * H);
        for (var z = 0; z < H; z++) for (var x = 0; x < W; x++) {
            var i = x + z * W;
            nx[i] = cur[i] || (x > 0 && cur[i - 1]) || (x < W - 1 && cur[i + 1]) || (z > 0 && cur[i - W]) || (z < H - 1 && cur[i + W]) ? 1 : 0;
        }
        cur = nx;
    }
    return cur;
}
function median(a) { if (!a.length) return null; a = a.slice().sort(function (p, q) { return p - q; }); return a[a.length >> 1]; }
function r3(v) { return Math.round(v * 1000) / 1000; }

// ---------------------------------------------------------------- 1) 開始位置（歩ける範囲を調べる出発点）
function pickStart() {
    // 既存の初期視点は使わず、常にコリジョンだけから選ぶ。歩ける範囲は出発点の高さで少し変わるので、
    // 同じ .hmap.json からは毎回同じ下書きが出るようにするため
    // 帯（床+0.3〜1.65m）が空いていて、周囲もいちばん広く空いているセル（collider_reach.js と同じ規則）
    var free = new Uint8Array(G2);
    for (var z = 0; z < G; z++) for (var x = 0; x < G; x++) {
        var i = x + z * G; if (data.hmap[i] == null) continue;
        var y = Math.max(0, Math.floor((data.hmap[i] - b.minY) / vh)), top = y;
        while (y < G - 1 && (occ(x, y + 1, z) || occ(x, y + 2, z))) { y++; if (occ(x, y, z)) top = y; }
        var sup = b.minY + (top + 1) * vh;
        var lo = Math.floor((sup + 0.30 - b.minY) / vh), hi = Math.min(G - 1, Math.floor((sup + 1.65 - b.minY) / vh));
        var blocked = false; for (var yy = lo; yy <= hi; yy++) if (occ(x, yy, z)) { blocked = true; break; }
        if (!blocked) free[i] = 1;
    }
    var d = edt(free, G, G), best = -1, bi = -1;
    for (var k = 0; k < G2; k++) if (d[k] > best) { best = d[k]; bi = k; }
    if (bi < 0 || best <= 0) return null;
    var bx = bi % G, bz = (bi / G) | 0;
    return { x: b.minX + (bx + 0.5) * vw, y: data.hmap[bi] + EYE, z: b.minZ + (bz + 0.5) * vd };
}

// ---------------------------------------------------------------- 2) 歩ける範囲（collider_reach.js と同じ幅優先探索）
function reachMap(st) {
    var eye = EYE;
    var fy = Collider.getSupportY(st.x, st.z, st.y);
    if (fy !== null) { var eh = st.y - fy; if (eh >= 0.8 && eh <= 2.4) eye = Math.min(1.8, Math.max(1.0, eh)); }
    var p0 = new Vec3(st.x, st.y, st.z);
    p0 = Collider.resolvePositionSwept(p0, p0, eye);
    var NX = Math.ceil(b.sx / STEP) + 2, NZ = Math.ceil(b.sz / STEP) + 2;
    function cellOf(p) { return { cx: Math.floor((p.x - b.minX) / STEP) + 1, cz: Math.floor((p.z - b.minZ) / STEP) + 1 }; }
    var visited = new Array(NX * NZ).fill(null);
    var c0 = cellOf(p0); visited[c0.cx + c0.cz * NX] = p0;
    var queue = [c0.cx + c0.cz * NX], dirs = [];
    for (var a = 0; a < 8; a++) dirs.push([Math.cos(a * Math.PI / 4), Math.sin(a * Math.PI / 4)]);
    for (var head = 0; head < queue.length; head++) {
        var p = visited[queue[head]];
        for (var d = 0; d < 8; d++) {
            var cur = p, tx = p.x + dirs[d][0] * STEP, tz = p.z + dirs[d][1] * STEP;
            for (var sub = 1; sub <= 2; sub++) {
                var tgt = new Vec3(p.x + (tx - p.x) * sub / 2, cur.y, p.z + (tz - p.z) * sub / 2);
                cur = Collider.resolvePositionSwept(cur, tgt, eye);
            }
            var cc = cellOf(cur);
            if (cc.cx < 0 || cc.cz < 0 || cc.cx >= NX || cc.cz >= NZ) continue;
            var k = cc.cx + cc.cz * NX;
            if (visited[k]) continue;
            if (Math.hypot(cur.x - tx, cur.z - tz) > STEP * 0.75) continue;
            visited[k] = cur; queue.push(k);
        }
    }
    return { NX: NX, NZ: NZ, visited: visited, eye: eye };
}

// ---------------------------------------------------------------- 本体
Collider.reset();
Collider.loadHmapJSON(data, function (err) {
    console.log = origLog;   // collider.js の読込ログは出さない
    if (err) { console.error('hmap 読込失敗: ' + err.message); process.exit(1); }
    Collider.setWalkMode(true);
    var st = pickStart();
    if (!st) { console.error('開始位置が決められません（空いているセルがありません）'); process.exit(1); }
    var R = reachMap(st), NX = R.NX, NZ = R.NZ, N = NX * NZ, eye = R.eye;
    function c2w(cx, cz) { return { x: b.minX + (cx - 1 + 0.5) * STEP, z: b.minZ + (cz - 1 + 0.5) * STEP }; }

    var reach = new Uint8Array(N), camY = new Float64Array(N);
    for (var i = 0; i < N; i++) if (R.visited[i]) { reach[i] = 1; camY[i] = R.visited[i].y; }
    // 家具の脚などの 1 セルの穴を埋める（部屋分けにだけ使う）
    var filled = new Uint8Array(N);
    for (var z = 0; z < NZ; z++) for (var x = 0; x < NX; x++) {
        var k = x + z * NX; if (reach[k]) { filled[k] = 1; continue; }
        if (x > 0 && x < NX - 1 && z > 0 && z < NZ - 1 &&
            ((reach[k - 1] && reach[k + 1]) || (reach[k - NX] && reach[k + NX]))) filled[k] = 1;
    }
    var D = edt(filled, NX, NZ);
    for (i = 0; i < N; i++) D[i] *= STEP;

    // ---- 部屋分け: 壁から離れた「芯」を種にして、壁からの距離の大きい順に広げる（watershed）
    var core = new Uint8Array(N);
    for (i = 0; i < N; i++) core[i] = D[i] > CORE_DIST ? 1 : 0;
    var cl = label(core, NX, NZ, true), keepId = {}, nRooms = 0, cnt = new Int32Array(cl.n + 1);
    for (i = 0; i < N; i++) cnt[cl.lab[i]]++;
    for (var c = 1; c <= cl.n; c++) if (cnt[c] * STEP * STEP >= CORE_MIN_M2) keepId[c] = ++nRooms;
    var room = new Int32Array(N);
    for (i = 0; i < N; i++) if (keepId[cl.lab[i]]) room[i] = keepId[cl.lab[i]];
    if (nRooms === 0) {   // 狭い物件: 全体を 1 部屋に
        nRooms = 1; for (i = 0; i < N; i++) if (filled[i]) room[i] = 1;
    } else {
        var order = [];
        for (i = 0; i < N; i++) if (filled[i] && !room[i]) order.push(i);
        order.sort(function (p, q) { return D[q] - D[p]; });
        var changed = true;
        while (changed) {   // 距離の大きい順に、隣がすでに部屋なら同じ部屋に入れる
            changed = false;
            for (var oi = 0; oi < order.length; oi++) {
                var j = order[oi]; if (room[j]) continue;
                var jx = j % NX, jz = (j / NX) | 0, best = 0, bd = -1;
                [[1,0],[-1,0],[0,1],[0,-1]].forEach(function (o) {
                    var nx = jx + o[0], nz = jz + o[1];
                    if (nx < 0 || nz < 0 || nx >= NX || nz >= NZ) return;
                    var n2 = nx + nz * NX; if (room[n2] && D[n2] > bd) { bd = D[n2]; best = room[n2]; }
                });
                if (best) { room[j] = best; changed = true; }
            }
        }
    }
    var rooms = [];
    for (var r = 1; r <= nRooms; r++) {
        var area = 0, bi = -1, bD = -1, ys = [];
        for (i = 0; i < N; i++) if (room[i] === r) {
            area++; if (reach[i]) ys.push(camY[i]);
            if (reach[i] && D[i] > bD) { bD = D[i]; bi = i; }
        }
        if (bi < 0) continue;
        var w = c2w(bi % NX, (bi / NX) | 0);
        rooms.push({ id: r, area: area * STEP * STEP, x: w.x, z: w.z, camY: camY[bi], medY: median(ys), clearance: bD });
    }

    // ---- 部屋の境目: 床の高さが違えば窓・ガラス戸とみなし、境目をふさぐ箱を置く
    var boxes = [], passages = [];
    for (var a = 0; a < rooms.length; a++) for (var c2 = a + 1; c2 < rooms.length; c2++) {
        var A = rooms[a], C = rooms[c2], mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9, m = 0;
        for (z = 0; z < NZ; z++) for (x = 0; x < NX; x++) {
            var k2 = x + z * NX, rr = room[k2]; if (rr !== A.id && rr !== C.id) continue;
            var other = rr === A.id ? C.id : A.id;
            if ((x > 0 && room[k2 - 1] === other) || (x < NX - 1 && room[k2 + 1] === other) ||
                (z > 0 && room[k2 - NX] === other) || (z < NZ - 1 && room[k2 + NX] === other)) {
                m++; mnx = Math.min(mnx, x); mxx = Math.max(mxx, x); mnz = Math.min(mnz, z); mxz = Math.max(mxz, z);
            }
        }
        if (m < 2) continue;
        var step = Math.abs(A.medY - C.medY), lo = c2w(mnx, mnz), hi = c2w(mxx, mxz);
        var info = { rooms: [A.id, C.id], x: (lo.x + hi.x) / 2, z: (lo.z + hi.z) / 2, floorStep: step };
        if (step >= GLASS_STEP) {
            var floor = Math.min(A.medY, C.medY) - eye;
            boxes.push([r3(lo.x - STEP / 2), r3(floor), r3(lo.z - STEP / 2), r3(hi.x + STEP / 2), r3(floor + BOX_HEIGHT), r3(hi.z + STEP / 2)]);
            info.box = true;
        }
        passages.push(info);
    }

    // ---- 未撮影の小部屋: 壁に囲まれていて、歩ける範囲にも含まれない空き（ボクセル格子で調べる）
    var floorY = median(rooms.map(function (q) { return q.medY - eye; })) || b.minY;
    var lo2 = Math.floor((floorY + 0.4 - b.minY) / vh), hi2 = Math.min(G, Math.floor((floorY + 1.8 - b.minY) / vh));
    var wall = new Uint8Array(G2), reachV = new Uint8Array(G2);
    for (z = 0; z < G; z++) for (x = 0; x < G; x++) {
        var nOcc = 0; for (var yy = Math.max(0, lo2); yy < hi2; yy++) nOcc += occ(x, yy, z);
        if (hi2 > lo2 && nOcc / (hi2 - lo2) > WALL_OCC) wall[x + z * G] = 1;
        var wx = b.minX + (x + 0.5) * vw, wz = b.minZ + (z + 0.5) * vd;
        var cx = Math.floor((wx - b.minX) / STEP) + 1, cz = Math.floor((wz - b.minZ) / STEP) + 1;
        if (cx >= 0 && cz >= 0 && cx < NX && cz < NZ && reach[cx + cz * NX]) reachV[x + z * G] = 1;
    }
    wall = dilate(wall, G, G, 2); reachV = dilate(reachV, G, G, 4);
    var freeV = new Uint8Array(G2);
    for (i = 0; i < G2; i++) freeV[i] = !wall[i] && !reachV[i] ? 1 : 0;
    var fl = label(freeV, G, G, false), border = {};
    for (i = 0; i < G; i++) { border[fl.lab[i]] = border[fl.lab[G2 - 1 - i]] = border[fl.lab[i * G]] = border[fl.lab[i * G + G - 1]] = 1; }
    var acc = {};
    for (i = 0; i < G2; i++) {
        var L = fl.lab[i]; if (!L || border[L]) continue;
        var s = acc[L] || (acc[L] = { n: 0, sx: 0, sz: 0 });
        s.n++; s.sx += b.minX + ((i % G) + 0.5) * vw; s.sz += b.minZ + (((i / G) | 0) + 0.5) * vd;
    }
    var closets = [];
    Object.keys(acc).forEach(function (L) {
        var s = acc[L], a2 = s.n * vw * vd;
        if (a2 >= CLOSET_MIN) closets.push({ x: s.sx / s.n, z: s.sz / s.n, area: a2 });
    });
    closets.sort(function (p, q) { return q.area - p.area; });

    // ---- 初期視点: いちばん広い部屋。向きは奥までいちばん見通せる方向（yaw=0 で -z を向く）
    var big = rooms.slice().sort(function (p, q) { return q.area - p.area; })[0];
    var bestT = -1, bestYaw = 0;
    for (var yd = 0; yd < 360; yd += 5) {
        var yr = yd * Math.PI / 180, fx = -Math.sin(yr), fz = -Math.cos(yr), t = 0;
        for (;;) {
            t += 0.05;
            var qx = Math.floor((big.x + fx * t - b.minX) / STEP) + 1, qz = Math.floor((big.z + fz * t - b.minZ) / STEP) + 1;
            if (qx < 0 || qz < 0 || qx >= NX || qz >= NZ || !filled[qx + qz * NX]) break;
        }
        if (t > bestT) { bestT = t; bestYaw = yd; }
    }

    // ---- 出力（point_cloud.json と同じ形式）
    var out = {
        initialCamera: { x: r3(big.x), y: r3(big.camY), z: r3(big.z), yaw: bestYaw, pitch: 0 },
        teleports: [],
        colliderBoxes: boxes,
    };
    rooms.forEach(function (q, idx) {
        out.teleports.push({ label: MARK + '場所' + (idx + 1), position: { x: r3(q.x), y: r3(q.camY), z: r3(q.z) },
                             radius: TP_RADIUS, menuOnly: true, draft: true });
    });
    closets.forEach(function (q, idx) {
        out.teleports.push({ label: MARK + '小部屋' + (idx + 1), position: { x: r3(q.x), y: r3(big.camY), z: r3(q.z) },
                             radius: TP_RADIUS, destinationUrl: '', draft: true });
    });
    fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');

    if (!opt.quiet) {
        console.log('下書きを書き出しました: ' + outPath);
        console.log('  部屋 ' + rooms.length + ' 個: ' + rooms.map(function (q) { return q.area.toFixed(1) + '㎡'; }).join(', '));
        console.log('  未撮影の小部屋 ' + closets.length + ' 個（360度画像を選んでください）: ' +
            closets.map(function (q) { return '(' + q.x.toFixed(2) + ', ' + q.z.toFixed(2) + ') ' + q.area.toFixed(1) + '㎡'; }).join(', '));
        passages.forEach(function (p) {
            console.log('  部屋' + p.rooms.join('↔') + ' の境目 (' + p.x.toFixed(2) + ', ' + p.z.toFixed(2) + ') 床の段差 ' +
                (p.floorStep * 100).toFixed(0) + 'cm → ' + (p.box ? 'ガラス用の箱を置きました' : '通路のまま（窓・ガラス戸なら管理ツールで箱を追加）'));
        });
        console.log('  初期視点 (' + big.x.toFixed(2) + ', ' + big.z.toFixed(2) + ') yaw ' + bestYaw + '°');
        if (outPath !== sceneJsonPath && !opt.out) console.log('  ' + path.basename(sceneJsonPath) + ' が既にあるので上書きしていません');
    }
});
