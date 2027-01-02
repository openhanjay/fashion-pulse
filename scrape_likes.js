/*
 * 상품별 "좋아요(관심)" 수를 받아 하루에 한 장씩 쌓는다.
 *
 * 좋아요는 랭킹보다 먼저 움직인다. 랭킹은 팔려야 올라가지만 좋아요는 "사고는 싶은데
 * 아직 안 산" 사람까지 센다. 그래서 자사 상품이 먹히는지 아닌지를 매출보다 며칠 앞서
 * 알려준다. 다만 누적값이라 그 자체로는 밋밋하고, 하루에 몇 개씩 붙는지(증감)를
 * 봐야 의미가 생긴다. 그러려면 날마다 찍어 쌓는 수밖에 없다.
 *
 * 쓰는 API (무신사 상품 페이지의 하트 숫자가 쓰는 것과 동일, 인증 없음):
 *   POST https://like.musinsa.com/like/api/v2/liketypes/goods/counts
 *   body: { "relationIds": ["7892120", ...] }   // 한 번에 200개까지
 *
 * 누구 것을 받나
 *  - 비바라비다 카탈로그 전부 (자사 상품 추적이 이 수집의 본래 목적)
 *  - 최신 랭킹 스냅샷에 올라온 상품 전부 (화면에서 상품 카드에 좋아요를 같이 적으려고)
 *
 * 산출물
 *  - data/likes/YYYY-MM-DD.json  그날 찍은 값. 한 번 쓰면 다시 안 고친다(= git이 가볍다).
 *  - data/likes_latest.json      가장 최근 값만. 화면이 파일 하나만 받으면 되게.
 *
 * 사용법: node scrape_likes.js [--brand vivalavida] [--only-brand]
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const LIKE_DIR = path.join(DATA_DIR, "likes");
const LATEST_FILE = path.join(DATA_DIR, "likes_latest.json");

const API = "https://like.musinsa.com/like/api/v2/liketypes/goods/counts";
const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  "Content-Type": "application/json",
  Accept: "application/json",
};

// 200개까지는 받아주고 466개는 "잘못된 파라미터"로 거절했다. 경계가 어디인지는
// 문서가 없어서, 확인된 200으로 끊는다. 한 묶음에 30ms라 나눠도 비용이 없다.
const BATCH = 200;
const RETRY = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const idOf = (u) => (String(u || "").match(/products\/(\d+)/) || [])[1];
const today = () => {
  // 수집은 한국 시간 기준으로 하루를 끊는다. UTC로 끊으면 한국 자정 수집분이
  // 전날 파일에 들어간다.
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
};

async function fetchBatch(ids) {
  for (let i = 0; i < RETRY; i += 1) {
    try {
      const res = await fetch(API, { method: "POST", headers: HEADERS, body: JSON.stringify({ relationIds: ids }) });
      const j = await res.json();
      const items = j && j.data && j.data.contents && j.data.contents.items;
      if (Array.isArray(items)) return items;
      // 에러 본문도 200으로 온다. 내용을 봐야 실패인 줄 안다.
      if (i === RETRY - 1) console.warn("  응답 이상:", JSON.stringify(j).slice(0, 160));
    } catch (e) {
      if (i === RETRY - 1) console.warn("  실패:", e.message);
    }
    await sleep(500 * (i + 1));
  }
  return [];
}

/* 비바라비다 카탈로그 + 최신 랭킹에 올라온 상품. 자사 상품이 먼저 오게 둔다 -
   중간에 끊겨도 본래 목적인 자사 추적은 남는다. */
function collectIds(brand, onlyBrand) {
  const ids = [];
  const seen = new Set();
  const add = (id) => { if (id && !seen.has(id)) { seen.add(id); ids.push(id); } };

  const catFile = path.join(DATA_DIR, "brand_catalog.json");
  if (fs.existsSync(catFile)) {
    const cat = JSON.parse(fs.readFileSync(catFile, "utf8"));
    for (const it of (cat[brand] && cat[brand].items) || []) add(String(it.id));
  }
  const brandCount = ids.length;
  if (onlyBrand) return { ids, brandCount };

  const index = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "musinsa_index.json"), "utf8"));
  const days = Object.keys(index).sort();
  const d = days[days.length - 1];
  for (const t of index[d] || []) {
    const f = path.join(DATA_DIR, `musinsa_${d}_${t}.json`);
    if (!fs.existsSync(f)) continue;
    const snap = JSON.parse(fs.readFileSync(f, "utf8"));
    for (const board of Object.keys(snap)) {
      if (board === "keywords") continue;
      for (const it of (snap[board] && snap[board].all) || []) add(idOf(it.url));
    }
  }
  return { ids, brandCount };
}

/* 상품 하나당 한 줄로 쓴다. 날마다 새 파일이라 git은 통째로 한 번만 저장하지만,
   사람이 열어볼 때 한 줄에 다 붙어 있으면 못 읽는다. */
function writeCounts(file, date, counts) {
  const ids = Object.keys(counts).sort();
  const lines = ids.map((id) => ` "${id}": ${counts[id]}`);
  fs.writeFileSync(file,
    `{\n "date": "${date}",\n "counts": {\n${lines.join(",\n")}\n }\n}\n`);
}

async function run() {
  const args = process.argv.slice(2);
  const arg = (k, d) => { const i = args.indexOf(k); return i !== -1 ? args[i + 1] : d; };
  const brand = arg("--brand", "vivalavida");
  const onlyBrand = args.includes("--only-brand");

  const { ids, brandCount } = collectIds(brand, onlyBrand);
  if (!ids.length) { console.log("받을 상품이 없다"); return; }
  console.log(`좋아요 수집: ${ids.length}개 (${brand} ${brandCount}개 + 랭킹 ${ids.length - brandCount}개)`);

  const counts = {};
  for (let i = 0; i < ids.length; i += BATCH) {
    const items = await fetchBatch(ids.slice(i, i + BATCH));
    for (const it of items) {
      if (typeof it.count === "number") counts[String(it.relationId)] = it.count;
    }
    if (i + BATCH < ids.length) await sleep(200);
  }

  const got = Object.keys(counts).length;
  if (!got) { console.error("한 건도 못 받았다 - 파일을 건드리지 않는다"); process.exitCode = 1; return; }

  fs.mkdirSync(LIKE_DIR, { recursive: true });
  const date = today();
  writeCounts(path.join(LIKE_DIR, `${date}.json`), date, counts);

  // 화면은 "지금 몇 개인지"만 필요하다. 날짜별 파일을 다 받게 하면 안 된다.
  writeCounts(LATEST_FILE, date, counts);

  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 3);
  console.log(`  ${date} 저장 ${got}건 (요청 ${ids.length}건)`);
  console.log(`  최다: ${top.map(([id, n]) => `${id} ${n.toLocaleString()}`).join(" / ")}`);
}

if (require.main === module) run().catch((e) => { console.error("실패:", e.message); process.exit(1); });
module.exports = { fetchBatch, collectIds };
