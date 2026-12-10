/*
 * 자사(비바라비다) 상품별 좋아요 수와 "하루에 몇 개씩 붙는지"를 계산한다.
 *
 * 누적 좋아요만 보면 오래된 상품이 늘 위에 있다. 2년 전에 올린 옷이 2만 개,
 * 지난주에 올린 옷이 60개면 순위는 나이 순이지 반응 순이 아니다.
 * 기획에 쓸 수 있는 건 "요즘 하루에 몇 개씩 붙나"다. 그래야 지금 먹히는 게
 * 무엇인지 보인다. 그래서 누적과 증가를 나란히 둔다.
 *
 * 재료: data/likes/YYYY-MM-DD.json (scrape_likes.js가 날마다 한 장씩 쌓는다)
 *       data/brand_catalog.json   (이름·가격·썸네일·품목)
 * 산출물: data/brand_likes.json
 *
 * 사용법: node build_brand_likes.js [--brand vivalavida]
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const LIKE_DIR = path.join(DATA_DIR, "likes");
const OUT_FILE = path.join(DATA_DIR, "brand_likes.json");

// 하루치만으로는 "늘고 있다"를 말할 수 없다. 최근 이만큼을 평균 내서 하루 증가로 쓴다.
// 화면은 고른 기간으로 다시 계산하지만, 이 값은 CLI에서 훑어볼 때 쓴다.
const GAIN_WINDOW = 7;

/*
 * 화면에서 1일부터 1년까지 골라 볼 수 있어야 하므로 시계열을 길게 들고 있어야 한다.
 * 그런데 466개 상품 × 2년을 날마다 다 적으면 파일이 5MB를 넘는다 - 화면 한 번
 * 열 때마다 그걸 받게 할 수는 없다.
 *
 * 그래서 최근 95일은 날마다, 그 앞은 이레에 한 점만 남긴다. 짧은 기간(1일·3일·1주)은
 * 하루도 안 빠진 값이 필요하지만, 반년·1년 증가는 시작점이 며칠 어긋나도 숫자가
 * 거의 안 변한다. 화면은 실제로 쓴 날짜를 같이 적어주니 속는 일도 없다.
 */
const DAILY_KEEP = 95;
const WEEKLY_SPAN = 365 * 2;

const THUMB_PREFIX = "https://image.msscdn.net/images/";
const packThumb = (u) => (u && u.startsWith(THUMB_PREFIX) ? u.slice(THUMB_PREFIX.length) : u || null);
const r1 = (v) => Math.round(v * 10) / 10;

/* 날짜별 파일을 읽어 { 날짜: {id: 수} }로 만든다. */
function readDays() {
  if (!fs.existsSync(LIKE_DIR)) return [];
  return fs.readdirSync(LIKE_DIR)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .map((f) => {
      const j = JSON.parse(fs.readFileSync(path.join(LIKE_DIR, f), "utf8"));
      return { date: j.date || f.slice(0, 10), counts: j.counts || {} };
    });
}

/*
 * 하루 평균 증가.
 *
 * 마지막 두 장의 차이만 쓰면 수집이 하루 빠진 날 두 배로 뛴다. 그래서 창 안의
 * 처음과 끝을 그 사이 "날짜 간격"으로 나눈다 - 빠진 날이 있어도 하루치로 환산된다.
 * 값이 줄어든 경우(좋아요 취소, 상품 교체)는 0으로 깎지 않고 그대로 둔다.
 * 음수가 뜨면 그건 숨길 게 아니라 봐야 할 신호다.
 */
/* 최근은 날마다, 그 앞은 이레에 하나. 시작과 끝은 무슨 일이 있어도 남긴다. */
function thin(series) {
  if (series.length <= DAILY_KEEP) return series;
  const cut = series.length - DAILY_KEEP;
  const old = series.slice(0, cut);
  const oldest = old[old.length - 1].d;
  const keep = [];
  for (let i = old.length - 1; i >= 0; i -= 7) {
    const pt = old[i];
    if ((new Date(oldest) - new Date(pt.d)) / 86400000 > WEEKLY_SPAN) break;
    keep.unshift(pt);
  }
  if (keep[0] !== old[0] && old.length) {
    const first = old[0];
    if ((new Date(oldest) - new Date(first.d)) / 86400000 <= WEEKLY_SPAN && keep[0] !== first) keep.unshift(first);
  }
  return keep.concat(series.slice(cut));
}

function gainPerDay(series, window) {
  const tail = series.slice(-window);
  if (tail.length < 2) return null;
  const a = tail[0], b = tail[tail.length - 1];
  const days = (new Date(b.d) - new Date(a.d)) / 86400000;
  if (!(days > 0)) return null;
  return r1((b.c - a.c) / days);
}

function run() {
  const args = process.argv.slice(2);
  const arg = (k, d) => { const i = args.indexOf(k); return i !== -1 ? args[i + 1] : d; };
  const brand = arg("--brand", "vivalavida");

  const catFile = path.join(DATA_DIR, "brand_catalog.json");
  if (!fs.existsSync(catFile)) { console.error("brand_catalog.json이 없다. scrape_brand_catalog.js를 먼저 돌려라."); process.exit(1); }
  const cat = JSON.parse(fs.readFileSync(catFile, "utf8"))[brand];
  if (!cat) { console.error(`카탈로그에 ${brand}가 없다`); process.exit(1); }

  const days = readDays();
  if (!days.length) { console.error("data/likes에 받아둔 날이 없다. scrape_likes.js를 먼저 돌려라."); process.exit(1); }
  const dates = days.map((d) => d.date);

  const items = [];
  for (const it of cat.items || []) {
    const id = String(it.id);
    // 그 상품이 찍힌 날만 모은다. 중간에 빠진 날을 0으로 채우면 "좋아요가 0이 됐다"가 된다.
    const series = [];
    for (const d of days) {
      const c = d.counts[id];
      if (typeof c === "number") series.push({ d: d.date, c });
    }
    if (!series.length) continue;
    const last = series[series.length - 1];
    items.push({
      id,
      n: it.name,
      p: it.price,
      dc: it.discount,
      g: packThumb(it.thumb),
      c1: it.cat1 || "",
      c2: it.cat2 || "",
      so: it.soldOut ? 1 : 0,
      rv: it.reviews || 0,
      // ns: 무신사 "신상품순"에서의 차례(0이 가장 최근). ud: 사진 올린 날(대략 등록일).
      ns: typeof it.newSeq === "number" ? it.newSeq : null,
      ud: it.upDate || null,
      likes: last.c,
      gain: gainPerDay(series, GAIN_WINDOW),
      series: thin(series),
    });
  }

  // 브랜드 전체 합계도 날마다 남긴다 - 개별 상품이 아니라 "우리 전체가 늘고 있나"를
  // 먼저 보게 된다.
  const totals = days.map((d) => {
    let sum = 0, n = 0;
    for (const it of items) {
      const c = d.counts[it.id];
      if (typeof c === "number") { sum += c; n += 1; }
    }
    return { d: d.date, c: sum, n };
  });

  const out = {
    brand,
    brandName: cat.brandName || brand,
    updatedAt: dates[dates.length - 1],
    days: dates.length,
    from: dates[0],
    to: dates[dates.length - 1],
    gainWindow: GAIN_WINDOW,
    dailyKeep: DAILY_KEEP,
    totals,
    items: items.sort((a, b) => b.likes - a.likes),
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out));

  const size = (fs.statSync(OUT_FILE).size / 1024).toFixed(0);
  console.log(`brand_likes.json 저장 (${size}KB)`);
  console.log(`  ${out.brandName} 상품 ${items.length}개 / 수집일 ${dates.length}일 (${out.from} ~ ${out.to})`);
  const withGain = items.filter((x) => x.gain !== null);
  if (!withGain.length) {
    console.log("  하루 증가는 수집일이 이틀 이상 쌓여야 나온다.");
    return;
  }
  console.log("  하루 증가 상위:");
  for (const x of [...withGain].sort((a, b) => b.gain - a.gain).slice(0, 8)) {
    console.log(`    ${String(x.likes).padStart(7)}개  +${String(x.gain).padStart(6)}/일  ${x.n.slice(0, 32)}`);
  }
}

if (require.main === module) run();
