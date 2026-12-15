/*
 * 무신사 브랜드 스냅을 받아, 상품마다 "몇 장에 들어갔는지"를 센다.
 *
 * 스냅은 브랜드가 올리는 착용 사진이고, 사진마다 그 안에 입은 상품이 태그로 붙는다.
 * 그래서 "이 상품을 몇 번이나 내보냈나"가 그대로 나온다 - 좋아요·랭킹이 시장의 반응이라면
 * 이건 우리가 쏟은 품이다. 둘을 나란히 놓아야 "안 민 건지, 밀었는데 안 먹힌 건지"가 갈린다.
 *
 * 쓰는 API (브랜드 스냅 탭이 쓰는 것과 동일, 인증 없음):
 *   GET content.musinsa.com/api2/content/snap/v2/brands/{slug}/snaps?size=100
 *
 * v1이 아니라 v2를 쓴다. v1에는 조회수(count)와 스냅 주소(linkUrl)가 없다.
 * 응답의 link.next를 따라가면 다음 쪽인데, 비바라비다는 2026-12 기준 59장이라 한 쪽에 다 온다.
 *
 * 상품 id(goodsNo)가 카탈로그·좋아요와 같은 번호라서 그대로 이어 붙는다.
 *
 * 산출물: data/brand_snap.json
 *   { "vivalavida": { brandName, updatedAt, snaps, from, to,
 *                     items: { "<상품id>": { n, views, snaps:[{id,d,t,v}] } } } }
 *   t는 썸네일 주소에서 공통 앞머리를 뗀 나머지다(화면에서 다시 붙인다).
 *
 * 사용법: node scrape_snap.js [--brand vivalavida]
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const SNAP_FILE = path.join(DATA_DIR, "brand_snap.json");

const DEFAULT_BRAND = "vivalavida";
const CDN = "https://image.msscdn.net/";
const PAGE_SIZE = 100;
const MAX_PAGES = 50; // 끝없이 도는 일이 없게. 한 쪽 100장이니 5,000장까지다.
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  Accept: "application/json",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Actions는 UTC로 도는데 우리가 보는 날짜는 한국 날짜다. 안 맞추면 아침 수집이 전날로 찍힌다.
const todayKst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

const firstPageUrl = (brand) =>
  `https://content.musinsa.com/api2/content/snap/v2/brands/${encodeURIComponent(brand)}/snaps?size=${PAGE_SIZE}`;

/* 썸네일은 전부 같은 주소로 시작한다. 상품마다 몇 장씩 쌓이니 앞머리를 떼서 저장한다. */
const trimCdn = (u) => String(u || "").replace(CDN, "");

async function fetchSnaps(brand) {
  let url = firstPageUrl(brand);
  const snaps = [];
  let brandName = "";
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const list = (j.data && j.data.list) || [];
    if (!list.length) break;
    for (const s of list) {
      for (const g of s.goods || []) {
        if (!brandName && g.brand && g.brand.brandName) brandName = g.brand.brandName;
      }
      snaps.push(s);
    }
    url = (j.link && j.link.next) || null;
    if (url) await sleep(300);
  }
  return { brandName, snaps };
}

/* 스냅을 상품별로 뒤집는다. 한 스냅에 상품이 여럿이면 그 상품 모두에 한 장씩 센다. */
function byGoods(snaps) {
  const items = {};
  for (const s of snaps) {
    const d = String(s.createdAt || "").slice(0, 10);
    const v = (s.count && s.count.viewCount) || 0;
    for (const g of s.goods || []) {
      const id = String(g.goodsNo || "");
      if (!id) continue;
      const row = (items[id] = items[id] || { n: 0, views: 0, snaps: [] });
      row.n += 1;
      row.views += v;
      row.snaps.push({ id: String(s.id), d, t: trimCdn(s.thumbnailUrl), v });
    }
  }
  // 최근 것이 먼저 보이게. 화면이 앞에서 몇 장만 잘라 쓰면 그게 최근 스냅이 된다.
  for (const row of Object.values(items)) row.snaps.sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0));
  return items;
}

async function run() {
  const args = process.argv.slice(2);
  const bi = args.indexOf("--brand");
  const brand = bi !== -1 ? args[bi + 1] : DEFAULT_BRAND;

  console.log(`브랜드 스냅 수집: ${brand}`);
  const { brandName, snaps } = await fetchSnaps(brand);
  if (!snaps.length) {
    // 한 장도 못 받았으면 기존 파일을 지우지 않는다 - 서버가 잠깐 막힌 것일 수 있다.
    console.error("  한 장도 못 받았다 - 파일을 건드리지 않는다");
    process.exitCode = 1;
    return;
  }

  const items = byGoods(snaps);
  const dates = snaps.map((s) => String(s.createdAt || "").slice(0, 10)).filter(Boolean).sort();
  const tagged = snaps.filter((s) => (s.goods || []).length).length;
  console.log(`  스냅 ${snaps.length}장 (상품 태그 있는 것 ${tagged}장), 상품 ${Object.keys(items).length}개`);
  console.log(`  기간 ${dates[0]} ~ ${dates[dates.length - 1]}`);

  const all = fs.existsSync(SNAP_FILE) ? JSON.parse(fs.readFileSync(SNAP_FILE, "utf8")) : {};
  all[brand] = {
    brandName: brandName || brand,
    updatedAt: todayKst(),
    snaps: snaps.length,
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
module.exports = { fetchSnaps, byGoods };
