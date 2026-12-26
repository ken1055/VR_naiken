#!/usr/bin/env node
/**
 * 物件一覧（タブ区切り）から D1 登録用の SQL を作る。
 *
 *   node scripts/make_seed.js properties.tsv > seed.sql
 *   npx wrangler d1 execute vr-naiken --local  --file=seed.sql   # ローカル
 *   npx wrangler d1 execute vr-naiken --remote --file=seed.sql   # 本番
 *
 * TSV の列: 物件名 <TAB> GCS バケット内のフォルダ（例: 10月1日/部屋） [<TAB> 住所 <TAB> 緯度 <TAB> 経度]
 * "#" で始まる行と空行は無視。
 *
 * ID はランダム（推測されにくい限定 URL のため）。同じフォルダが既に登録済みなら
 * 何もしない（INSERT ... WHERE NOT EXISTS）ので、何度流しても二重登録にならない。
 * seed.sql と properties.tsv は ID・物件情報を含むので git に入れない（.gitignore 済み）。
 */
'use strict';
const fs = require('fs');
const crypto = require('crypto');

const BUCKET = 'https://storage.googleapis.com/vr_naiken_properties/';
const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function newId(len) {
    const buf = crypto.randomBytes(len);
    let s = '';
    for (const b of buf) s += ID_ALPHABET[b % ID_ALPHABET.length];
    return s;
}
function q(v) {
    return v == null || v === '' ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'";
}

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/make_seed.js properties.tsv > seed.sql'); process.exit(1); }

const out = [];
for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const [title, folder, address, lat, lng] = line.split('\t').map(function (s) { return (s || '').trim(); });
    if (!title || !folder) { console.error('skip (列が足りない): ' + line); continue; }
    const segs = folder.split('/').filter(Boolean);
    const sceneUrl = BUCKET + segs.map(encodeURIComponent).join('/') + '/';
    const latN = parseFloat(lat), lngN = parseFloat(lng);
    out.push(
        'INSERT INTO properties (id, title, scene_url, address, lat, lng) SELECT ' +
        [q(newId(8)), q(title), q(sceneUrl), "'" + String(address || '').replace(/'/g, "''") + "'",
         isFinite(latN) ? latN : 'NULL', isFinite(lngN) ? lngN : 'NULL'].join(', ') +
        ' WHERE NOT EXISTS (SELECT 1 FROM properties WHERE scene_url = ' + q(sceneUrl) + ');'
    );
}
process.stdout.write(out.join('\n') + '\n');
