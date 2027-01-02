/*
 * 배포 전용 가지(gh-pages)를 만든다.
 *
 * 왜 필요한가: GitHub Pages가 올려주는 사이트는 1GB까지다. 그런데 main은 2.95GB다 —
 * 랭킹 판본(스냅샷)이 하루 12MB씩 128일 쌓여서 29CM 2,076MB + 무신사 801MB가 됐다.
 * 2026-12-13 밤 빌드가 끝내 실패했고, 그때 사이트의 모든 파일이 0바이트로 서빙되면서
 * 대시보드가 "데이터가 없어요"만 띄웠다. 파일은 멀쩡했는데 배포가 비어 있었던 것이다.
 *
 * 그래서 main은 원본 보관소로 그대로 두고, 가벼운 사본만 gh-pages 가지에 올린다.
 *   - 최근 14일: 판본을 시각별로 전부 (그날 평균/08시/12시… 비교가 살아 있어야 한다)
 *   - 그 이전:   하루 한 장만, 한 줄로 줄여서 (날짜별 비교는 되고, 시각별 비교만 빠진다)
 *   - 인덱스 두 개는 남긴 판본에 맞춰 다시 쓴다 — 안 그러면 화면이 없는 파일을 부르고,
 *     fetch 하나가 실패하면 그 날짜 전체가 안 뜬다.
 *   - product_meta.json(50MB)은 빼둔다. 화면은 product_meta_slim.json만 받는다.
 *
 * 파일을 복사하지 않고 git 내부 객체를 그대로 재사용한다(update-index --index-info).
 * 그대로 올리는 파일은 main에 이미 있는 blob을 가리키기만 하므로 저장소가 1바이트도 안 는다.
 * 새로 생기는 건 한 줄로 줄인 옛 판본뿐인데, 그건 한 번 만들면 다시는 안 바뀐다.
 *
 * 사용법:
 *   node build_pages.js              # HEAD로 gh-pages를 갱신
 *   node build_pages.js --ref <커밋> # 다른 커밋 기준
 *   node build_pages.js --dry        # 크기만 재보고 아무것도 안 만든다
 */

const { execFileSync } = require("child_process");
const path = require("path");

const REPO = __dirname;
const BRANCH = "gh-pages";
const KEEP_FULL_DAYS = 14; // 시각별 비교를 살려두는 기간
const DROP = new Set(["data/product_meta.json"]); // 화면이 안 받는 큰 파일

const git = (args, opts = {}) =>
  execFileSync("git", args, { cwd: REPO, maxBuffer: 1 << 30, encoding: opts.raw ? "buffer" : "utf8", ...opts });

const MB = (b) => (b / 1048576).toFixed(0) + "MB";

/* data/musinsa_2026-12-10_08-00.json → { src:"musinsa", date:"2026-12-10", time:"08-00" } */
function parseSnap(p) {
  const m = p.match(/^data\/(cm29|musinsa)_(\d{4}-\d{2}-\d{2})_(\d{2}-\d{2})\.json$/);
  return m ? { src: m[1], date: m[2], time: m[3] } : null;
}

function listTree(ref) {
  const out = git(["ls-tree", "-r", "-l", ref]);
  const rows = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    // "100644 blob <sha> <size>\t<path>"
    const tab = line.indexOf("\t");
    const [mode, , sha, size] = line.slice(0, tab).split(/\s+/);
    rows.push({ mode, sha, size: Number(size), path: line.slice(tab + 1) });
  }
  return rows;
}

/* 내용을 객체로 넣고 sha를 받는다. 같은 내용이면 같은 sha라서 두 번 넣어도 안 는다. */
const writeBlob = (text) =>
  git(["hash-object", "-w", "--stdin"], { input: Buffer.from(text, "utf8") }).trim();

const readBlob = (sha) => git(["cat-file", "blob", sha], { raw: true }).toString("utf8");

function run() {
  const args = process.argv.slice(2);
  const ri = args.indexOf("--ref");
  const ref = ri !== -1 ? args[ri + 1] : "HEAD";
  const dry = args.includes("--dry");

  const rows = listTree(ref);
  const snaps = rows.filter((r) => parseSnap(r.path));

  /* 기준일은 달력의 오늘이 아니라 "가장 최근 판본이 찍힌 날"이다.
     수집이 며칠 멈춰도 보존 범위가 통째로 날아가지 않게 하려는 것이다. */
  const dates = [...new Set(snaps.map((r) => parseSnap(r.path).date))].sort();
  const newest = dates[dates.length - 1];
  const ageDays = (d) => Math.round((new Date(newest) - new Date(d)) / 864e5);

  /* 옛 날짜는 하루 한 장만 남긴다. 집계 스크립트들이 times[0]을 쓰므로 같은 걸 고른다. */
  const firstOfDay = new Map(); // "src|date" → time
  for (const r of snaps) {
    const s = parseSnap(r.path);
    const k = s.src + "|" + s.date;
    if (!firstOfDay.has(k) || s.time < firstOfDay.get(k)) firstOfDay.set(k, s.time);
  }

  const entries = []; // { mode, sha, path, size }
  const keptTimes = { musinsa: {}, cm29: {} };
  let asIs = 0, shrunk = 0, dropped = 0;

  for (const r of rows) {
    if (DROP.has(r.path)) { dropped += r.size; continue; }

    const s = parseSnap(r.path);
    if (!s) { entries.push(r); asIs += r.size; continue; }

    if (ageDays(s.date) < KEEP_FULL_DAYS) {
      entries.push(r);
      asIs += r.size;
      (keptTimes[s.src][s.date] = keptTimes[s.src][s.date] || []).push(s.time);
      continue;
    }
    if (firstOfDay.get(s.src + "|" + s.date) !== s.time) { dropped += r.size; continue; }

    const min = JSON.stringify(JSON.parse(readBlob(r.sha)));
    const sha = dry ? r.sha : writeBlob(min);
    // 길이가 아니라 바이트로 센다 - 한글은 한 글자가 3바이트라 length로 재면 한참 모자라게 나온다
    const size = Buffer.byteLength(min, "utf8");
    entries.push({ mode: r.mode, sha, path: r.path, size });
    shrunk += size;
    (keptTimes[s.src][s.date] = keptTimes[s.src][s.date] || []).push(s.time);
  }

  /* 인덱스를 남긴 판본에 맞춘다. 화면은 인덱스에 적힌 시각을 그대로 fetch 하는데,
     하나라도 없으면 Promise.all이 깨져서 그 날짜가 통째로 안 뜬다. */
  for (const src of ["musinsa", "cm29"]) {
    const p = `data/${src}_index.json`;
    const row = entries.find((e) => e.path === p);
    if (!row) continue;
    const idx = {};
    for (const d of Object.keys(keptTimes[src]).sort()) idx[d] = keptTimes[src][d].sort();
    const text = JSON.stringify(idx, null, 2) + "\n";
    row.sha = dry ? row.sha : writeBlob(text);
    const size = Buffer.byteLength(text, "utf8");
    asIs += size - row.size;
    row.size = size;
  }

  /* Jekyll을 끈다. 안 끄면 Pages가 파일 수천 개를 한 장씩 훑느라 빌드가 길어지고,
     밑줄로 시작하는 이름을 제 마음대로 숨긴다. */
  if (!entries.some((e) => e.path === ".nojekyll")) {
    entries.push({ mode: "100644", sha: dry ? null : writeBlob(""), path: ".nojekyll", size: 0 });
  }

  const total = entries.reduce((a, e) => a + e.size, 0);
  console.log(`기준 커밋: ${git(["rev-parse", "--short", ref]).trim()} (최신 판본 ${newest})`);
  console.log(`  그대로 올림   ${String(entries.length - 0).padStart(5)}개 중 ${MB(asIs)}`);
  console.log(`  한 줄로 줄임  ${MB(shrunk)}`);
  console.log(`  뺌            ${MB(dropped)}`);
  console.log(`  사이트 크기   ${MB(total)} / 한도 1024MB`);
  /* 하루에 2.7MB씩(옛 판본 한 장) 는다. 한도에 닿기 전에 소리가 나야 한다 -
     조용히 넘어가면 Pages 빌드가 실패하고, 그때는 사이트 파일이 전부 0바이트가 된다. */
  if (total > 1024 * 1048576) {
    console.error("  !! 1GB를 넘었다. 배포하면 Pages가 사이트를 통째로 비운다. KEEP_FULL_DAYS를 줄여라.");
    process.exit(1);
  }
  if (total > 900 * 1048576) console.warn("  !! 900MB를 넘었다. 보존 범위를 손볼 때가 됐다.");
  if (dry) return;

  /* 작업 폴더를 건드리지 않고 임시 인덱스에서 트리를 만든다 —
     3GB짜리 작업 폴더를 체크아웃하지 않아도 된다. */
  const idxFile = path.join(REPO, ".git", "pages-index");
  const env = { ...process.env, GIT_INDEX_FILE: idxFile };
  try { require("fs").unlinkSync(idxFile); } catch { /* 없으면 그만 */ }
  const info = entries.map((e) => `${e.mode} ${e.sha}\t${e.path}`).join("\n") + "\n";
  git(["update-index", "--index-info"], { input: Buffer.from(info, "utf8"), env });
  const tree = git(["write-tree"], { env }).trim();

  /* 내용이 그대로면 손대지 않는다. 안 그러면 수집에 변화가 없는 회차에도 새 커밋이 생겨
     Pages가 매번 다시 빌드한다. */
  try {
    const old = git(["rev-parse", "--verify", `${BRANCH}^{tree}`], { stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (old === tree) { console.log(`  ${BRANCH} 그대로 (바뀐 게 없음)`); return; }
  } catch { /* 가지가 아직 없다 */ }

  /* 부모 없는 커밋 하나로 덮어쓴다(push --force).
     배포 기록을 쌓아봐야 쓸모가 없고 - 언제든 main에서 다시 만들 수 있다 -
     Actions의 얕은 체크아웃(depth=1)에서 부모를 이어 붙이려 하면 push가 거부된다. */
  const msg = `deploy: ${git(["rev-parse", "--short", ref]).trim()} 기준 사이트 (${MB(total)})`;
  const commit = git(["commit-tree", tree, "-m", msg]).trim();
  git(["update-ref", `refs/heads/${BRANCH}`, commit]);
  console.log(`  ${BRANCH} = ${commit.slice(0, 7)}  (git push --force origin ${BRANCH})`);
}

if (require.main === module) run();
module.exports = { parseSnap, KEEP_FULL_DAYS };
