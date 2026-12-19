/*
 * 무신사 스냅을 상품별로 받아, 상품마다 "몇 장에 들어갔는지"를 센다.
 *
 * 스냅은 세 갈래다. 이 셋을 합쳐야 상품 페이지의 "이 상품을 활용한 스냅"과 수가 맞는다.
 *   BRAND_SNAP    브랜드가 올린 것     = 우리가 민 것
 *   CODISHOP_SNAP 무신사 코디가 올린 것 = 무신사가 밀어준 것
 *   USER_SNAP     손님이 올린 것       = 손님이 자발적으로 입고 찍은 것
 * 셋을 나눠 세는 이유는 뜻이 정반대여서다. 좋아요가 안 붙은 상품이 "안 민 것"인지
 * "밀었는데 안 먹힌 것"인지, 손님 스냅이 붙는지는 "팔린 뒤 실제로 입는지"를 말해준다.
 *
 * 쓰는 API (상품 페이지 스냅 칸이 쓰는 것과 동일, 인증 없음):
 *   GET content.musinsa.com/api2/content/snap/v1/snaps?goodsNos=MUSINSA:{번호}&size=100
 *
 * 함정 둘.
 *  - goodsNos는 번호만 주면 400이다. 'PLATFORM:GOODSNO' 꼴이어야 한다(MUSINSA:5395574).
 *    brandId·goodsNo 같은 이름은 400도 안 내고 그냥 무시한 채 전체 피드를 돌려준다 -
 *    그래서 처음에 "스냅 0장"이 나왔다. 받아온 스냅에 그 상품이 실제로 태그됐는지 꼭 센다.
 *  - 한 번에 여러 상품을 물어도 size는 전체 합에 걸린다. 100개를 물으면 100장에서 잘리므로
 *    link.next를 끝까지 따라가야 한다. 안 그러면 인기 상품이 조용히 깎인다.
 *
 * 산출물: data/brand_snap.json
 *   { "vivalavida": { brandName, updatedAt, snaps, from, to,
 *                     items: { "<상품id>": { n, b, c, u, views, clicks, snaps:[{id,d,t,v,k}] } } } }
 *   n=전체 장수, b=브랜드, c=무신사 코디, u=손님. k는 그 스냅의 갈래(b/c/u).
 *   t는 썸네일 주소에서 공통 앞머리를 뗀 나머지다(화면에서 다시 붙인다).
 *
 * 사용법: node scrape_snap.js [--brand vivalavida]
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const SNAP_FILE = path.join(DATA_DIR, "brand_snap.json");
const CATALOG_FILE = path.join(DATA_DIR, "brand_catalog.json");

const DEFAULT_BRAND = "vivalavida";
const API = "https://content.musinsa.com/api2/content/snap/v1/snaps";
const CDN = "https://image.msscdn.net/";
const GOODS_PER_CALL = 50; // 주소가 1.3KB쯤 된다. 100개도 받아주지만 쪽수가 길어진다.
const PAGE_SIZE = 100;
const MAX_PAGES = 60; // 한 묶음이 6,000장을 넘을 일은 없다. 무한 루프 방지선.
const KEEP_PER_ITEM = 24; // 화면은 띠로 펼친다. 장수(n)는 그대로 두고 목록만 자른다.
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  Accept: "application/json",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Actions는 UTC로 도는데 우리가 보는 날짜는 한국 날짜다. 안 맞추면 아침 수집이 전날로 찍힌다.
const todayKst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

/* 썸네일은 전부 같은 주소로 시작한다. 장마다 쌓이니 앞머리를 떼서 저장한다. */
const trimCdn = (u) => String(u || "").replace(CDN, "");

const KIND = { BRAND_SNAP: "b", CODISHOP_SNAP: "c", USER_SNAP: "u" };

function readCatalog(brand) {
  if (!fs.existsSync(CATALOG_FILE)) return [];
  const all = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
  return ((all[brand] && all[brand].items) || []).map((i) => String(i.id));
}

/* 상품 묶음 하나를 끝까지 받아온다. size가 묶음 전체에 걸리므로 next를 다 따라간다. */
async function fetchBatch(ids) {
  const q = ids.map((id) => `goodsNos=MUSINSA:${encodeURIComponent(id)}`).join("&");
  let url = `${API}?size=${PAGE_SIZE}&${q}`;
  const out = [];
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const list = (j.data && j.data.list) || [];
    if (!list.length) break;
    out.push(...list);
    url = (j.link && j.link.next) || null;
    if (url) await sleep(200);
  }
  return out;
}

/* 스냅을 상품별로 뒤집는다. 한 장에 상품이 여럿이면 그 상품 모두에 한 장씩 센다.
   우리 카탈로그에 없는 상품(같이 찍힌 남의 옷)은 버린다. */
function foldIntoItems(snaps, idSet, items, seen) {
  for (const s of snaps) {
    const sid = String(s.id);
    const d = String(s.createdAt || "").slice(0, 10);
    const ag = s.aggregations || {};
    const k = KIND[s.contentType] || "u";
    const tagged = (s.goods || []).map((g) => String(g.goodsNo)).filter((id) => idSet.has(id));
    if (!tagged.length) continue;
    seen.set(sid, d);
    for (const id of tagged) {
      const row = (items[id] = items[id] || { n: 0, b: 0, c: 0, u: 0, views: 0, clicks: 0, snaps: [] });
      if (row.snaps.some((x) => x.id === sid)) continue; // 쪽이 겹쳐 같은 장이 두 번 올 수 있다
      row.n += 1;
      row[k] += 1;
      row.views += ag.viewCount || 0;
      row.clicks += ag.goodsClickCount || 0;
      row.snaps.push({ id: sid, d, t: trimCdn(s.thumbnailUrl), v: ag.viewCount || 0, k });
    }
  }
}

async function run() {
  const args = process.argv.slice(2);
  const bi = args.indexOf("--brand");
  const brand = bi !== -1 ? args[bi + 1] : DEFAULT_BRAND;

  const ids = readCatalog(brand);
  if (!ids.length) {
    console.error("카탈로그가 없다 - 먼저 node scrape_brand_catalog.js");
    process.exitCode = 1;
    return;
  }
  console.log(`상품별 스냅 수집: ${brand} (상품 ${ids.length}개)`);

  const idSet = new Set(ids);
  const items = {};
  const seen = new Map(); // 스냅 id -> 날짜. 여러 상품에 걸린 장을 한 번만 센다.
  let failed = 0;
  for (let i = 0; i < ids.length; i += GOODS_PER_CALL) {
    const chunk = ids.slice(i, i + GOODS_PER_CALL);
    try {
      foldIntoItems(await fetchBatch(chunk), idSet, items, seen);
    } catch (e) {
      failed += chunk.length;
      console.warn(`  ${i}~${i + chunk.length}번째 묶음 실패(${e.message}) - 건너뛴다`);
    }
    if (i + GOODS_PER_CALL < ids.length) await sleep(250);
  }

  if (!seen.size) {
    // 한 장도 못 받았으면 기존 파일을 지우지 않는다 - 서버가 잠깐 막힌 것일 수 있다.
    console.error("  한 장도 못 받았다 - 파일을 건드리지 않는다");
    process.exitCode = 1;
    return;
  }
  if (failed > ids.length / 4) {
    console.error(`  ${failed}개 상품을 못 받았다(1/4 초과) - 파일을 건드리지 않는다`);
    process.exitCode = 1;
    return;
  }

  // 최근 것이 먼저 보이게. 화면이 앞에서 몇 장만 잘라 쓰면 그게 최근 스냅이 된다.
  let trimmed = 0;
  for (const row of Object.values(items)) {
    row.snaps.sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0));
    if (row.snaps.length > KEEP_PER_ITEM) { trimmed += row.snaps.length - KEEP_PER_ITEM; row.snaps.length = KEEP_PER_ITEM; }
  }

  const dates = [...seen.values()].filter(Boolean).sort();
  const kinds = Object.values(items).reduce((a, r) => ({ b: a.b + r.b, c: a.c + r.c, u: a.u + r.u }), { b: 0, c: 0, u: 0 });
  console.log(`  스냅 ${seen.size}장 (브랜드 ${kinds.b} · 무신사 코디 ${kinds.c} · 손님 ${kinds.u})`);
  console.log(`  스냅이 있는 상품 ${Object.keys(items).length}개 / ${ids.length}개, 기간 ${dates[0]} ~ ${dates[dates.length - 1]}`);
  if (trimmed) console.log(`  상품당 ${KEEP_PER_ITEM}장까지만 목록에 남김(${trimmed}장은 수만 셈)`);

  const all = fs.existsSync(SNAP_FILE) ? JSON.parse(fs.readFileSync(SNAP_FILE, "utf8")) : {};
  all[brand] = {
    brandName: (all[brand] && all[brand].brandName) || brand,
    updatedAt: todayKst(),
    snaps: seen.size,
    from: dates[0] || null,
    to: dates[dates.length - 1] || null,
    items,
  };

  /* 상품 한 줄씩 써서 git 델타가 작게 남도록 한다(brand_catalog.json과 같은 방식). */
  const lines = Object.keys(all).sort().map((b) => {
    const v = all[b];
    const rows = Object.keys(v.items).sort().map((id) => `  ${JSON.stringify(id)}:${JSON.stringify(v.items[id])}`).join(",\n");
    return `${JSON.stringify(b)}:{"brandName":${JSON.stringify(v.brandName)},"updatedAt":${JSON.stringify(v.updatedAt)},` +
      `"snaps":${v.snaps},"from":${JSON.stringify(v.from)},"to":${JSON.stringify(v.to)},"items":{\n${rows}\n}}`;
  });
  fs.writeFileSync(SNAP_FILE, `{\n${lines.join(",\n")}\n}\n`);

  const top = Object.entries(items).sort((a, b) => b[1].n - a[1].n).slice(0, 3);
  console.log(`  저장: brand_snap.json (${(fs.statSync(SNAP_FILE).size / 1024).toFixed(0)}KB)`);
  console.log(`  최다: ${top.map(([id, r]) => `${id} ${r.n}장`).join(" / ")}`);
}

if (require.main === module) run().catch((e) => { console.error("실패:", e.message); process.exit(1); });
module.exports = { fetchBatch, foldIntoItems };
