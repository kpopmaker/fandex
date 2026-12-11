// FANDEX 실데이터 수집기. GitHub Actions에서 15분마다 실행된다.
//
//   네이버 뉴스(30분) ─┐
//   멜론 TOP100(1시간) ─┼─▶ 변수별 원점수(0 이상, 상한 없음) ─▶ 가격·KMI ─▶ market-data 브랜치
//   Last.fm(하루 1번) ─┘
//
// 실행: PREV_DIR=<이전 market-data 내용> OUT_DIR=<출력 폴더> npx tsx scripts/market/collect.ts
// 필요한 환경변수: FANDEX_NAVER_NEWS_CLIENT_ID, FANDEX_NAVER_NEWS_CLIENT_SECRET, YOUTUBE_API_KEY

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import universeFile from '../../data/market/universe.json';
import disbandedFile from '../../data/market/disbanded.json';
import youtubeChannelsFile from '../../data/market/youtube-channels.json';
import { createChartMatcher, decodeEntities, normalizeName, parseBugs, parseMelon } from './charts';
import {
  articleScore,
  VARIABLE_ORDER,
  fanFloat,
  fandomScore,
  musicScore,
  albumScore,
  MIN_RAW,
  newsScore,
  riskScore,
  withMinimum,
  momentumScore,
  packRaw,
  priceFromRaw,
  unpackRaw,
  type RawScores,
} from '../../lib/market/formula';
import {
  METRIC_ORDER,
  type ChartEntry,
  type HistoryFile,
  type HistoryEntry,
  type LatestFile,
  type NewsHeadline,
  type RunReport,
  type AlbumPick,
  MARKET_DATA_VERSION,
} from '../../lib/market/dataFiles';
import type { AlbumHistoryFile } from '../../lib/market/albumHistoryFile';

type Group = (typeof universeFile.groups)[number];
const GROUPS: Group[] = universeFile.groups;

const SLOT_MS = 15 * 60 * 1000;
/** 음원 차트 점수를 평균 내는 구간과 최대 보관 개수 */
const CHART_WINDOW_MS = 24 * 60 * 60 * 1000;
const CHART_SNAPSHOTS = 26;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const KST_OFFSET_MS = 9 * HOUR_MS;

const PREV_DIR = process.env.PREV_DIR ?? 'market-prev';
const OUT_DIR = process.env.OUT_DIR ?? 'market-out';
const NOW = Date.now();
const SLOT = Math.floor(NOW / SLOT_MS);
const SLOT_TIME = SLOT * SLOT_MS;

function kstDay(time: number): number {
  return Math.floor((time + KST_OFFSET_MS) / DAY_MS);
}

function kstDateString(time: number): string {
  return new Date(time + KST_OFFSET_MS).toISOString().slice(0, 10);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ─────────────────────────── 상태 파일 ───────────────────────────

type TaggedArticle = { h: string; d: number; b?: 1; c?: 1; r?: 1 };
type ExampleFlag = 'b' | 'c' | 'r';
/** 예시 기사를 남겨 둘 기간(그 변수의 집계 기간과 같다) */
const EXAMPLE_DAYS: Record<ExampleFlag, number> = { b: 90, c: 30, r: 90 };
/**
 * 브랜드·활동·조정은 30일과 90일 집계를 섞는다(2026-11-12 사용자 요청: 0점으로 몰리지 않게).
 * 30일 안에 해당 기사가 없는 그룹도 90일 기록으로 서로 구분된다.
 */
const SHORT_DAYS = 30;
const LONG_DAYS = 90;

/** 이 숫자를 올리면 이전 기록을 버리고 새 기준(KMI 1,000)으로 다시 시작한다. */
const DATA_EPOCH = 23;

type State = {
  version: string;
  epoch?: number;
  divisor: number | null;
  prevPrices: Record<string, number>;
  prevFloats: Record<string, number>;
  news: {
    at: number;
    byId: Record<string, { count: number; headlines: NewsHeadline[] }>;
  } | null;
  tagged: Record<string, TaggedArticle[]>;
  /**
   * 그룹별로 기사를 빠짐없이 가지고 있는 시작 시각(ms). 0이면 처음부터 전부.
   * 네이버는 최근 1,000건까지만 주므로 기사가 많은 그룹은 이보다 앞선 기사가 없다.
   */
  coverageFrom?: Record<string, number>;
  /** 그룹별 최근 8일 관련 기사(링크 해시, 발행 시각). 뉴스/이슈 = 7일 하루 평균 */
  newsTimes?: Record<string, Array<[string, number]>>;
  /** 그룹별 최근 8일 '제목에 그룹명이 있는' 기사(해시, 시각, 제목, 링크). 많이 보도된 이슈를 묶는 데 쓴다 */
  newsTitles?: Record<string, Array<[string, number, string, string]>>;
  /** 날짜(한국)별 멜론 TOP100에 든 그룹 곡 [순위, 곡명]. 1주 전과 곡 변화를 비교한다 */
  trackDays?: Record<string, Record<string, Array<[number, string]>>>;
  /** 브랜드·활동·조정 점수에 잡힌 최근 기사 예시 */
  examples?: Record<string, Record<ExampleFlag, NewsHeadline[]>>;
  chart: { at: number; entries: ChartEntry[]; pointsById: Record<string, number>; source?: 'melon' | 'bugs' } | null;
  /** 최근 24시간 차트 스냅샷(음원 점수를 평균 내 야간 톱니를 없앤다) */
  chartRecent?: Array<{ at: number; points: Record<string, number> }>;
  youtube?: {
    date: string;
    byId: Record<string, { subscribers: number | null; views: number; videos: number }>;
  } | null;
};

function readJson<T>(path: string, gz = false): T | null {
  if (!existsSync(path)) return null;
  try {
    const buffer = readFileSync(path);
    return JSON.parse((gz ? gunzipSync(buffer) : buffer).toString('utf8')) as T;
  } catch (error) {
    console.warn(`could not read ${path}:`, (error as Error).message);
    return null;
  }
}

const previousState = readJson<State>(join(PREV_DIR, 'state.json.gz'), true);
const sameEpoch = previousState?.epoch === DATA_EPOCH;

const state: State = (sameEpoch ? previousState : null) ?? {
  version: MARKET_DATA_VERSION,
  epoch: DATA_EPOCH,
  divisor: null,
  prevPrices: {},
  prevFloats: {},
  news: null,
  tagged: {},
  chart: null,
};

const history: HistoryFile = (sameEpoch ? readJson<HistoryFile>(join(PREV_DIR, 'history.json.gz'), true) : null) ?? {
  version: MARKET_DATA_VERSION,
  ids: [],
  startedAt: SLOT_TIME,
  recent: [],
  hourly: [],
  daily: [],
};

const report: RunReport = {
  runAt: NOW,
  slotTime: SLOT_TIME,
  sources: {},
  notes: [],
};

// ─────────────────────────── 공통 텍스트 처리 ───────────────────────────

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nameMatcher(names: string[]): RegExp {
  const parts = names.map((name) => {
    const escaped = escapeRegExp(name);
    // 영문 이름은 단어 경계로, 한글 이름은 그대로 찾는다.
    return /^[\x00-\x7f]+$/.test(name) ? `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])` : escaped;
  });
  return new RegExp(parts.join('|'));
}

const MATCHERS = new Map(GROUPS.map((group) => [group.id, nameMatcher(group.matchNames)]));

/** 라인업·시상식 기사 판별용 이름(3글자 이상만, 흔한 2글자 이름은 오탐이 많아 뺀다) */
const LINEUP_NAMES = GROUPS.map((group) => group.matchNames.filter((name) => name.length >= 3));

/** 여러 그룹이 함께 나열된 기사(라인업, 수상자 명단 등)인지 */
function isLineupArticle(text: string): boolean {
  let groups = 0;
  for (const names of LINEUP_NAMES) {
    if (names.some((name) => text.includes(name))) {
      groups += 1;
      if (groups >= 3) return true;
    }
  }
  return false;
}

/** 아이돌 기사라면 거의 항상 들어가는 맥락어. 동음이의어(카드, 시크릿 등) 기사를 걸러낸다. */
const CONTEXT_WORDS = [
  '그룹', '멤버', '컴백', '앨범', '아이돌', '걸그룹', '보이그룹', '데뷔', '무대', '신곡', '콘서트',
  '팬', '음원', '뮤직비디오', '타이틀곡', '음악방송', '투어', '소속사', '엔터', '차트', '가수',
  '노래', '밴드', '공연', '페스티벌', '케이팝', 'K팝', 'K-팝', 'K-POP', 'KPOP', '활동', '리더',
  '화보', '광고', '앰배서더', '예능', '출연',
];

// 2026-11-12 사용자 요청으로 판단 기준을 넓혔다(패션·뷰티·굿즈, 공연·방송 출연, 부상·불참 등).
const BRAND_WORDS = ['광고', '모델', '앰배서더', '엠버서더', '홍보대사', '뮤즈', '협업', '컬래버', '콜라보', '화보', '캠페인', '브랜드', '패션', '뷰티', '코스메틱', '화장품', '착용', '룩북', '굿즈', '팝업', '한정판', '에디션', '제휴', '파트너십', '포토월', '론칭', '런칭'];
const COMEBACK_WORDS = ['컴백', '티저', '신곡', '발매', '쇼케이스', '음악방송', '음방', '1위', '트랙리스트', '뮤직비디오', '타이틀곡', '미니앨범', '정규', '선공개', '월드투어', '콘서트', '팬미팅', '공연', '무대', '출연', '방송', '예능', '라디오', '축제', '페스티벌', '팬사인회', '팬콘', '투어', '시상식', '라이브', '녹화', '촬영', '앨범', '음원', '싱글', '리패키지', 'OST'];
// 조정 신호 키워드(2026-11-29 QA에서 정리).
// 뺀 것: '부상'(외조부상·"신예로 부상"까지 잡혔다 — 샤이니 민호 철인3종 기사가 부정으로 분류됐다),
//        '폭로'(예능 토크: 소녀시대 '전참시' 숙소 폭로전), '비판'(칼럼 인용구), '사생활'(너무 넓다).
// 넣은 것: 실제 악재인데 빠져 있던 혐의·고발·폭행·마약·도박·횡령·실형.
const RISK_WORDS = ['논란', '사과문', '사과', '의혹', '소송', '분쟁', '탈퇴', '해체', '불화', '갈등', '고소', '고발', '혐의', '폭행', '마약', '도박', '횡령', '실형', '학폭', '열애설', '계약 해지', '계약해지', '하차', '물의', '음주', '악플', '활동 중단', '활동중단', '불참', '취소', '휴식기', '건강 문제', '입대', '루머', '표절', '조작', '사재기', '갑질', '결별'];
/**
 * 제목에 이 말이 있으면 부정으로 세지 않는다(혐의나 루머가 풀린 기사).
 * 2026-12-10 추가: 종식·잠재웠·일단락·해프닝·봉합 — '2NE1 불화설 종식', '리센느 원이, 진정성으로 논란 잠재웠다'처럼
 * 루머가 **풀렸다는** 기사가 '불화·논란'으로 잡혀 2NE1 조정이 88점(가격 −15%)이었다.
 * 해명·부인은 여전히 넣지 않는다 — 누구 얘기인지 알 수 없을 때가 있다(2026-11-29 '민희진 승소' 사례).
 */
const RISK_CLEARED = ['무혐의', '불기소', '사실무근', '종식', '잠재웠', '잠재운', '일단락', '해프닝', '봉합'];

/**
 * 제3자 사건을 말하는 제목(추모·피해자·예방 캠페인 등). 그룹은 악재의 당사자가 아니다.
 * 2026-12-10: 뉴욕 지하철 폭행 사망 사건에 에스파 닝닝·BTS RM이 추모 글을 올리자
 * '폭행·혐오·논란'이 잡혀 에스파 조정이 44.9 → 76.0점(가격 약 −10%)으로 올랐다.
 */
const RISK_THIRD_PARTY = ['추모', '애도', '피해자', '유족', '기부', '위로', '동참', '혐오', '고인', '빈소', '조문', '예방'];

/**
 * 오래전 일을 돌아보는 제목. 지금 벌어진 악재가 아니다.
 * 2026-12-10: 씨엘의 '2NE1 해체 10년' 인터뷰 세 건으로 2NE1 조정이 상한(100점, 가격 −30%)에 닿았다.
 * 같은 날 재집계에서 '해체 당시 심경 고백'처럼 햇수가 없는 회고가 남아 표현을 넓혔다(RISK_LOOKING_BACK).
 */
const RISK_RETROSPECTIVE = [/\d+\s*년\s*만/, /\d+\s*년\s*전/, /\d+\s*년\s*지났/, /\d+\s*주년/, /\d+\s*년\s*앞두/];
const RISK_LOOKING_BACK = ['당시', '회상', '돌아보', '그때', '추억', '재결합', '재결성', '시절'];

/**
 * 해산 자체를 가리키는 말. 이미 해산한 지 오래된 팀에겐 '지금 벌어진 일'이 아니라 **상태**다.
 * 2026-12-10 사용자 요청: 해산한 지 1년이 지난 팀은 이 말들을 악재로 세지 않는다
 * (2NE1은 2016년 해체인데 '씨엘, 2NE1 해체에 아쉬움' 류 기사로 조정이 상한에 닿았다).
 * 소송·논란·취소 같은 다른 악재어는 그대로 센다.
 */
const RISK_STATE_WORDS = ['해체', '해산', '탈퇴', '결별'];
const DISBANDED_GRACE_DAYS = 365;
const DISBANDED_AT: Record<string, { at: string }> = disbandedFile.groups;

/** 해산한 지 1년이 지난 팀인가(그렇다면 해산 관련 단어는 악재로 세지 않는다) */
function longDisbanded(id: string): boolean {
  const at = DISBANDED_AT[id]?.at;
  if (!at) return false;
  const when = Date.parse(`${at}T00:00:00+09:00`);
  return Number.isFinite(when) && NOW - when > DISBANDED_GRACE_DAYS * DAY_MS;
}

/**
 * 이미 팀을 떠난 멤버 기사. 그룹의 현재 악재가 아니다.
 * 2026-12-10: 'AB6IX 출신 임영민 음주운전', '빅뱅 출신 승리 마약 다큐'가 그룹 악재로 잡혔다.
 */
const RISK_FORMER_MEMBER = ['출신', '전 멤버', '전멤버', '탈퇴한', '떠난', '前'];

/** 이름과 악재어 사이에 이게 있으면 다른 절(節)이다. 하나까지만 봐준다('그룹 멤버, OOO 논란' 형태) */
const CLAUSE_BOUNDARY = new Set([',', '，', '·', '…', '→', '"', "'", '\u201c', '\u201d', '\u2018', '\u2019', '「', '」', '[', ']', '(', ')', '《', '》', '|', '/']);
/** 이름과 악재어가 이보다 멀면 다른 얘기로 본다(글자 수) */
const RISK_NEAR_CHARS = 18;
const RISK_MAX_BOUNDARIES = 1;

function wordSpans(text: string, words: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const word of words) {
    let from = text.indexOf(word);
    while (from >= 0) {
      spans.push([from, from + word.length]);
      from = text.indexOf(word, from + 1);
    }
  }
  return spans;
}

/**
 * 악재 기사로 셀지 — 제목에서 **그룹 이름 가까이에** 악재어가 있을 때만 센다(2026-12-10 사용자 요청).
 * 예전에는 제목 어디든 악재어가 있으면 셌다. 그래서 그룹이 추모·응원하는 쪽이거나
 * 남의 사건을 다룬 기사도 그룹 악재가 됐다('BTS RM, 美 지하철 폭행 사망 사건 추모 동참').
 * 지금은 ①제목에 그룹 이름이 있고 ②이름과 악재어 사이가 18자 이내이며 ③그 사이 구두점이 1개 이하,
 * ④제3자 사건·회고·전 멤버 표현이 없을 때만 센다.
 * 실데이터 4,375건에서 184건 → 101건(근접 규칙) → 92건(회고·전 멤버 제외)으로 줄고 추모 오탐은 0이 됐다.
 */
function riskInTitle(title: string, names: readonly string[], skipStateWords = false): boolean {
  if (containsAny(title, RISK_CLEARED)) return false;
  if (containsAny(title, RISK_THIRD_PARTY)) return false;
  if (containsAny(title, RISK_FORMER_MEMBER)) return false;
  if (RISK_RETROSPECTIVE.some((pattern) => pattern.test(title))) return false;
  if (containsAny(title, RISK_LOOKING_BACK)) return false;
  const words = skipStateWords ? RISK_WORDS.filter((word) => !RISK_STATE_WORDS.includes(word)) : RISK_WORDS;
  const riskSpans = wordSpans(title, words);
  if (!riskSpans.length) return false;
  const nameSpans = wordSpans(title, names);
  if (!nameSpans.length) return false;
  for (const [riskStart, riskEnd] of riskSpans) {
    for (const [nameStart, nameEnd] of nameSpans) {
      const gap = nameStart <= riskStart ? title.slice(nameEnd, riskStart) : title.slice(riskEnd, nameStart);
      if (gap.length > RISK_NEAR_CHARS) continue;
      const boundaries = [...gap].filter((character) => CLAUSE_BOUNDARY.has(character)).length;
      if (boundaries <= RISK_MAX_BOUNDARIES) return true;
    }
  }
  return false;
}

/** 기사에 처음 걸린 키워드(더보기에서 '왜 잡혔는지' 보여주는 용도) */
function firstWord(text: string, words: readonly string[]): string | undefined {
  return words.find((word) => text.includes(word));
}

function containsAny(text: string, words: readonly string[]): boolean {
  return words.some((word) => text.includes(word));
}

/**
 * 이름이 일상어라 본문에 스치기만 해도 잡히는 그룹. 제목에 그룹명이 있는 기사만 센다.
 * 호라이즌: '뉴 호라이즌', '호라이즌 조선' 등으로 30일 290건이 잡혔는데 제목에 이름이 든 기사는 0건이었다(2026-11-20).
 */
const TITLE_ONLY_IDS = new Set(['hori7on']);


/** 이름이 흔한 단어라 맥락어 없이 검색하면 다른 기사가 쏟아지는 그룹 */
const AMBIGUOUS_IDS = new Set([
  'itzy', 'kard', 'buzz', 'secret', 'ikon', 'winner', 'kara', 'vixx', 'pow', 'kiiikiii', 'billlie', 'lucy',
  'ahof', 'onewe', 'seeya', 'whib', 'dxmon', 'csr', 'highlight', 'astro', 'pentagon', 'treasure',
  'tempest', 'evnne', 'touched', 'waker', 'epex', 'aen', 'blitzers', 'trendz', 'ninei', 'and2ble',
  'unis', 'izna', 'naze', 'idid', 'justb', 'classy', 'madein', 'wei', 'ntx', 'tiot', 'aimers',
  'unchild', 'apink', 'day6', 'exo', 'onf', 'xlov', 'newbeat', 'davichi',
]);

/** 사진만 있는 기사([포토] 등)는 행사 하나에 수백 건씩 나와서 기사 수에서 뺀다. */
const PHOTO_TITLE = /^\s*[\[(【<]?\s*(포토|사진|PHOTO|Photo|화보\s*\+|스타포토|MD포토|포토엔|포토S|TD포토|SS포토|HD포토|영상|VIDEO|Video|움짤)/;
const PHOTO_TAG = /\[(?:[^\]]*포토[^\]]*|[^\]]*PHOTO[^\]]*|사진)\]/;

function isPhotoArticle(title: string): boolean {
  return PHOTO_TITLE.test(title) || PHOTO_TAG.test(title) || /\[포토\]|\(포토\)|\[사진\]/.test(title);
}

function hashLink(link: string): string {
  return createHash('sha1').update(link).digest('hex').slice(0, 12);
}

// ─────────────────────────── 네이버 뉴스 ───────────────────────────

type NaverItem = { title: string; originallink: string; link: string; description: string; pubDate: string };

const NAVER_ID = process.env.FANDEX_NAVER_NEWS_CLIENT_ID ?? '';
const NAVER_SECRET = process.env.FANDEX_NAVER_NEWS_CLIENT_SECRET ?? '';
let naverCalls = 0;

async function naverSearch(query: string, start: number): Promise<NaverItem[]> {
  const url = `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(query)}&display=100&start=${start}&sort=date`;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    naverCalls += 1;
    const response = await fetch(url, {
      headers: { 'X-Naver-Client-Id': NAVER_ID, 'X-Naver-Client-Secret': NAVER_SECRET },
    });
    if (response.ok) {
      const body = (await response.json()) as { items?: NaverItem[] };
      return body.items ?? [];
    }
    if (response.status === 429 || response.status >= 500) {
      await sleep(1000 * attempt);
      continue;
    }
    throw new Error(`naver ${response.status}`);
  }
  throw new Error('naver retry exhausted');
}

type GroupNews = {
  count: number;
  headlines: NewsHeadline[];
  tagged: TaggedArticle[];
  examples: Record<ExampleFlag, NewsHeadline[]>;
  fetched: number;
  pages: number;
};

type NewsDiagnostics = {
  queries: string[];
  fetched: number;
  nameHits: number;
  photoSkipped: number;
  contextMiss: number;
  lineupSkipped: number;
  coverageDays?: number;
};
const newsDiagnostics: Record<string, NewsDiagnostics> = {};

type NewsEntry = { item: NaverItem; time: number; text: string; titleMatch: boolean };

/**
 * days: 며칠 전까지 거슬러 볼지(실시간 수집 1일, 과거 복원은 더 길게)
 * maxStart: 네이버가 허용하는 마지막 시작 위치(최대 1000건)
 */
async function collectGroupNews(
  group: Group,
  options: { days: number; maxStart: number } = { days: 1, maxStart: 301 },
): Promise<GroupNews & { entries: NewsEntry[]; coverageFrom: number }> {
  const ambiguous = AMBIGUOUS_IDS.has(group.id) && group.englishName !== group.koreanName;
  // 흔한 단어 이름은 '한글명 영문명'으로 먼저 찾고, 적게 나오면 영문명으로 한 번 더 찾는다.
  const queries = group.newsQueries.length
    ? group.newsQueries
    : ambiguous
      ? [`${group.koreanName} ${group.englishName}`, group.englishName]
      : [group.koreanName];
  const matcher = MATCHERS.get(group.id)!;
  const titleOnly = TITLE_ONLY_IDS.has(group.id);
  const cutoff = NOW - DAY_MS;
  const pageUntil = NOW - options.days * DAY_MS;
  let coverageFrom = NOW;
  const seen = new Set<string>();
  // 같은 보도자료가 여러 매체에 그대로 실리면 한 건으로 센다.
  const seenTitles = new Set<string>();
  const relevant: NewsEntry[] = [];
  const diag: NewsDiagnostics = { queries: [], fetched: 0, nameHits: 0, photoSkipped: 0, contextMiss: 0, lineupSkipped: 0 };
  let fetched = 0;
  let pages = 0;

  for (const query of queries) {
    if (diag.queries.length && relevant.length >= 5) break;
    diag.queries.push(query);
    for (let start = 1; start <= options.maxStart; start += 100) {
      const items = await naverSearch(query, start);
      pages += 1;
      fetched += items.length;
      let oldest = Infinity;
      for (const item of items) {
        const time = Date.parse(item.pubDate);
        if (Number.isFinite(time)) oldest = Math.min(oldest, time);
        const key = item.originallink || item.link;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const title = decodeEntities(item.title);
        const text = `${title} ${decodeEntities(item.description)}`;
        if (!matcher.test(text)) continue;
        diag.nameHits += 1;
        if (group.excludeKeywords.some((word) => text.includes(word))) continue;
        if (isPhotoArticle(title)) {
          diag.photoSkipped += 1;
          continue;
        }
        if (!containsAny(text, CONTEXT_WORDS)) {
          diag.contextMiss += 1;
          continue;
        }
        const titleKey = title.replace(/[^0-9A-Za-z가-힣]/g, '').slice(0, 40);
        if (seenTitles.has(titleKey)) continue;
        seenTitles.add(titleKey);
        // 제목에 그룹명이 없고 여러 그룹이 나열된 기사(라인업·수상 명단)는 이 그룹 기사로 보지 않는다.
        const titleMatch = matcher.test(title);
        if (!titleMatch && isLineupArticle(text)) {
          diag.lineupSkipped += 1;
          continue;
        }
        if (titleOnly && !titleMatch) continue;
        relevant.push({ item: { ...item, title }, time, text, titleMatch });
      }
      if (Number.isFinite(oldest)) coverageFrom = Math.min(coverageFrom, oldest);
      // 이번 페이지가 모두 볼 기간 안이면 다음 페이지를 더 본다.
      if (items.length < 100 || oldest < pageUntil) {
        if (items.length < 100) coverageFrom = Math.min(coverageFrom, 0);
        break;
      }
    }
  }
  diag.coverageDays = coverageFrom === 0 ? Infinity : Math.round(((NOW - coverageFrom) / DAY_MS) * 10) / 10;
  diag.fetched = fetched;
  if (ambiguous || relevant.length >= 150) newsDiagnostics[group.id] = diag;

  const within24h = relevant.filter((entry) => entry.time >= cutoff);
  const tagged: TaggedArticle[] = [];
  const examples: Record<ExampleFlag, NewsHeadline[]> = { b: [], c: [], r: [] };
  for (const entry of relevant) {
    const brand = containsAny(entry.text, BRAND_WORDS);
    const comeback = containsAny(entry.text, COMEBACK_WORDS);
    // 조정은 유일하게 점수를 깎는 변수라 오탐 비용이 크다. 그래서 설명문은 보지 않고 제목만,
    // 그것도 그룹 이름 가까이에 악재어가 있을 때만 센다(riskInTitle).
    const risk = riskInTitle(entry.item.title, group.matchNames, longDisbanded(group.id));
    if (!brand && !comeback && !risk) continue;
    // 예시는 제목에 그룹명이 있는 기사만(무슨 기사가 점수를 움직였는지 보여주는 용도)
    if (entry.titleMatch) {
      const headline = { title: entry.item.title, url: entry.item.originallink || entry.item.link, publishedAt: entry.time };
      if (brand && examples.b.length < 8) examples.b.push({ ...headline, keyword: firstWord(entry.text, BRAND_WORDS) });
      if (comeback && examples.c.length < 8) examples.c.push({ ...headline, keyword: firstWord(entry.text, COMEBACK_WORDS) });
      if (risk && examples.r.length < 8) examples.r.push({ ...headline, keyword: firstWord(entry.item.title, RISK_WORDS) });
    }
    tagged.push({
      h: hashLink(entry.item.originallink || entry.item.link),
      d: kstDay(entry.time),
      ...(brand ? { b: 1 as const } : {}),
      ...(comeback ? { c: 1 as const } : {}),
      ...(risk ? { r: 1 as const } : {}),
    });
  }

  return {
    count: within24h.length,
    // 대표 기사는 제목에 그룹명이 들어간 기사만(본문에 이름만 스친 기사를 보여주지 않게)
    headlines: within24h.filter((entry) => entry.titleMatch).slice(0, 3).map((entry) => ({
      title: entry.item.title,
      url: entry.item.originallink || entry.item.link,
      publishedAt: entry.time,
    })),
    tagged,
    examples,
    fetched,
    pages,
    entries: relevant,
    coverageFrom,
  };
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (index < items.length) {
        const current = items[index];
        index += 1;
        await worker(current);
        await sleep(120);
      }
    }),
  );
}

/** 과거 복원 일수(새 기준으로 처음 시작할 때 이만큼의 일별 마감 기록을 만든다) */
const BACKFILL_DAYS = Number(process.env.BACKFILL_DAYS ?? 90);
/** 지난 기사까지 깊게 받을 때: 복원 첫날의 30일 집계까지, 최대 1,000건(네이버 한도) */
const DEEP_NEWS = { days: BACKFILL_DAYS + 31, maxStart: 901 };
/** 깊게 받은 그룹의 관련 기사 시각(과거 복원에 쓴다) */
const deepNewsTimes = new Map<string, number[]>();

async function refreshNews(): Promise<void> {
  const age = state.news ? NOW - state.news.at : Infinity;
  // 과거 복원 전(지수 기준점이 없을 때)에는 캐시를 쓰지 않는다.
  // 2026-11-22: 첫 실행이 멜론 실패로 멈추면서 기사 범위 기록을 지웠는데, 다음 실행이 캐시라 깊게 다시 받지 않았고,
  // 그 상태로 기준점이 박혀 90일 복원이 통째로 건너뛰어졌다.
  const needDeep = state.divisor === null && !Object.keys(state.coverageFrom ?? {}).length;
  if (age < 25 * 60 * 1000 && !needDeep) {
    report.sources.naver = { status: 'cached', at: state.news!.at };
    return;
  }
  if (!NAVER_ID || !NAVER_SECRET) {
    report.sources.naver = { status: 'skipped', detail: 'missing credentials' };
    return;
  }

  const byId: NonNullable<State['news']>['byId'] = {};
  const failures: string[] = [];
  let fetched = 0;
  let pages = 0;
  const today = kstDay(NOW);

  state.coverageFrom ??= {};
  state.newsTimes ??= {};
  state.newsTitles ??= {};
  state.examples ??= {};
  const deepFetched: string[] = [];
  // 실시간은 30일 집계면 충분하지만, 과거 복원 전에는 복원 첫날의 30일 집계에 쓸 기사까지 남겨 둔다.
  const keepDays = state.divisor === null ? BACKFILL_DAYS + LONG_DAYS + 1 : LONG_DAYS + 1;
  await runWithConcurrency(GROUPS, 3, async (group) => {
    try {
      // 처음 보는 그룹은 지난 기사까지 깊게 받아 30일 집계를 바로 채운다.
      const deep = !(group.id in state.coverageFrom!);
      const result = await collectGroupNews(group, deep ? DEEP_NEWS : undefined);
      if (deep) {
        state.coverageFrom![group.id] = result.coverageFrom;
        deepFetched.push(group.id);
        deepNewsTimes.set(group.id, result.entries.map((entry) => entry.time));
      }
      byId[group.id] = { count: result.count, headlines: result.headlines };
      fetched += result.fetched;
      pages += result.pages;
      const existing = new Map((state.tagged[group.id] ?? []).map((article) => [article.h, article]));
      for (const article of result.tagged) existing.set(article.h, article);
      state.tagged[group.id] = [...existing.values()].filter((article) => today - article.d < keepDays);

      // 뉴스/이슈(7일 하루 평균)에 쓸 최근 8일 기사
      const times = new Map(state.newsTimes![group.id] ?? []);
      for (const entry of result.entries) times.set(hashLink(entry.item.originallink || entry.item.link), entry.time);
      // 뉴스 점수는 90일 기사까지 반영하므로 91일치를 둔다.
      state.newsTimes![group.id] = [...times.entries()].filter(([, time]) => time > NOW - (LONG_DAYS + 1) * DAY_MS);

      // 많이 보도된 이슈를 묶을 최근 8일 기사 제목(제목에 그룹명이 있는 기사만)
      const titles = new Map((state.newsTitles![group.id] ?? []).map((item) => [item[0], item]));
      for (const entry of result.entries) {
        if (!entry.titleMatch || entry.time <= NOW - 8 * DAY_MS) continue;
        const url = entry.item.originallink || entry.item.link;
        titles.set(hashLink(url), [hashLink(url), entry.time, entry.item.title, url]);
      }
      state.newsTitles![group.id] = [...titles.values()].filter(([, time]) => time > NOW - 8 * DAY_MS);

      const previousExamples = state.examples![group.id] ?? { b: [], c: [], r: [] };
      const merged = {} as Record<ExampleFlag, NewsHeadline[]>;
      for (const flag of ['b', 'c', 'r'] as const) {
        const byUrl = new Map([...previousExamples[flag], ...result.examples[flag]].map((item) => [item.url, item]));
        merged[flag] = [...byUrl.values()]
          .filter((item) => item.publishedAt > NOW - EXAMPLE_DAYS[flag] * DAY_MS)
          .sort((a, b) => b.publishedAt - a.publishedAt)
          .slice(0, 6);
      }
      state.examples![group.id] = merged;
    } catch (error) {
      failures.push(`${group.id}: ${(error as Error).message}`);
      const previous = state.news?.byId[group.id];
      if (previous) byId[group.id] = previous;
    }
  });

  const ok = failures.length < GROUPS.length / 2;
  if (ok) state.news = { at: NOW, byId };
  report.sources.naver = {
    status: ok ? (failures.length ? 'partial' : 'ok') : 'failed',
    at: NOW,
    calls: naverCalls,
    pages,
    fetched,
    failures: failures.slice(0, 20),
    failureCount: failures.length,
    deepFetched,
    diagnostics: newsDiagnostics,
  };
}

// ─────────────────────────── 벅스 실시간 차트 ───────────────────────────

const matchChartArtist = createChartMatcher(GROUPS);

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

/** Node fetch가 끊기면 curl로 다시 받는다. */
async function fetchHtml(url: string, attempts: string[], referer?: string): Promise<string> {
  const headers: Record<string, string> = { 'User-Agent': BROWSER_UA, 'Accept-Language': 'ko-KR,ko;q=0.9' };
  if (referer) headers.Referer = referer;
  try {
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    attempts.push('node:ok');
    return await response.text();
  } catch (error) {
    const cause = (error as Error & { cause?: { code?: string } }).cause;
    attempts.push(`node:${cause?.code ?? (error as Error).message}`);
  }
  const { execFileSync } = await import('node:child_process');
  try {
    const html = execFileSync(
      'curl',
      ['-sSL', '--max-time', '30', '-A', BROWSER_UA, '-H', 'Accept-Language: ko-KR,ko;q=0.9', ...(referer ? ['-H', `Referer: ${referer}`] : []), url],
      { encoding: 'utf8', maxBuffer: 30 * 1024 * 1024 },
    );
    attempts.push('curl:ok');
    return html;
  } catch (error) {
    attempts.push(`curl:${(error as Error).message.split('\n')[0].slice(0, 120)}`);
  }
  throw new Error(`fetch failed: ${url}`);
}

function chartEntries(rows: Array<{ rank: number; title: string; artist: string }>) {
  const pointsById: Record<string, number> = {};
  const entries: ChartEntry[] = rows.map((row) => {
    const artistId = matchChartArtist(row.artist);
    if (artistId) pointsById[artistId] = (pointsById[artistId] ?? 0) + (101 - row.rank);
    return { rank: row.rank, title: row.title, artist: row.artist, artistId };
  });
  return { entries, pointsById };
}

async function refreshChart(): Promise<void> {
  const age = state.chart ? NOW - state.chart.at : Infinity;
  if (age < 55 * 60 * 1000 && state.chart?.source === 'melon') {
    report.sources.melon = { status: 'cached', at: state.chart!.at };
    return;
  }
  const attempts: string[] = [];
  try {
    const rows = parseMelon(await fetchHtml('https://www.melon.com/chart/index.htm', attempts, 'https://www.melon.com/'));
    if (rows.length < 50) throw new Error(`melon parsed only ${rows.length} rows`);

    const { entries, pointsById } = chartEntries(rows);
    state.chart = { at: NOW, entries, pointsById, source: 'melon' };
    rememberChart(pointsById);
    // 그날의 마지막 차트를 남겨 두고 1주 전과 곡 변화를 비교한다.
    const today = kstDateString(NOW);
    const tracks: Record<string, Array<[number, string]>> = {};
    for (const entry of entries) if (entry.artistId) (tracks[entry.artistId] ??= []).push([entry.rank, entry.title]);
    state.trackDays = Object.fromEntries(
      Object.entries({ ...(state.trackDays ?? {}), [today]: tracks }).filter(
        ([date]) => Date.parse(`${date}T00:00:00+09:00`) > NOW - 10 * DAY_MS,
      ),
    );
    report.sources.melon = {
      status: 'ok',
      at: NOW,
      attempts,
      rows: rows.length,
      matchedRows: entries.filter((entry) => entry.artistId).length,
      matchedGroups: Object.keys(pointsById).length,
    };
  } catch (error) {
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause;
    report.sources.melon = {
      status: 'failed',
      detail: `${(error as Error).message}${cause ? ` (${cause.code ?? ''} ${cause.message ?? ''})` : ''}`,
      attempts,
    };
  }
}

// ─────────────────────────── 유튜브 ───────────────────────────

const YOUTUBE_KEY = process.env.YOUTUBE_API_KEY ?? '';
const YOUTUBE_CHANNELS = youtubeChannelsFile.channels as Record<string, { channelId: string }>;

async function refreshYoutube(): Promise<void> {
  const today = kstDateString(NOW);
  // 오늘 이미 받았으면 새로 연결된 채널만 받는다.
  const sameDay = state.youtube?.date === today;
  const entries = Object.entries(YOUTUBE_CHANNELS).filter(
    ([id]) => !sameDay || !(id in state.youtube!.byId),
  );
  if (!entries.length) {
    report.sources.youtube = { status: 'cached', detail: today };
    return;
  }
  if (!YOUTUBE_KEY) {
    report.sources.youtube = { status: 'skipped', detail: 'missing credentials' };
    return;
  }
  const byChannel = new Map(entries.map(([id, channel]) => [channel.channelId, id]));
  const byId: NonNullable<State['youtube']>['byId'] = sameDay ? { ...state.youtube!.byId } : {};
  try {
    for (let start = 0; start < entries.length; start += 50) {
      const ids = entries.slice(start, start + 50).map(([, channel]) => channel.channelId);
      const response = await fetch(
        `https://www.googleapis.com/youtube/v3/channels?part=statistics&id=${ids.join(',')}&key=${YOUTUBE_KEY}`,
      );
      if (!response.ok) throw new Error(`youtube ${response.status}`);
      const body = (await response.json()) as {
        items?: Array<{
          id: string;
          statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean; viewCount?: string; videoCount?: string };
        }>;
      };
      for (const item of body.items ?? []) {
        const groupId = byChannel.get(item.id);
        if (!groupId) continue;
        byId[groupId] = {
          subscribers: item.statistics?.hiddenSubscriberCount ? null : Number(item.statistics?.subscriberCount ?? 0),
          views: Number(item.statistics?.viewCount ?? 0),
          videos: Number(item.statistics?.videoCount ?? 0),
        };
      }
    }
    state.youtube = { date: today, byId };
    report.sources.youtube = {
      status: 'ok',
      detail: today,
      channels: entries.length,
      received: Object.keys(byId).length,
      partialRefresh: sameDay,
    };
  } catch (error) {
    report.sources.youtube = { status: 'failed', detail: (error as Error).message };
  }
}


function viewsOf(id: string): number | null {
  return state.youtube?.byId[id]?.views ?? null;
}

/** 1주 전(7~9일 전 중 가장 가까운 날) 멜론 TOP100에 있던 그룹 곡 */
// ─────────────────────────── 멜론 주간 차트 기록(music-archive 브랜치) ───────────────────────────

type MelonWeek = { points: Record<string, number>; tracks: Record<string, Array<[number, string]>> };
/** 주(월요일 날짜 번호) → 그 주 멜론 주간 TOP100의 그룹별 점수·곡 */
let melonWeeks: Map<number, MelonWeek> | null = null;

async function loadMelonWeeks(): Promise<Map<number, MelonWeek> | null> {
  if (melonWeeks) return melonWeeks;
  try {
    const url = process.env.FANDEX_MELON_WEEKLY_URL ?? 'https://raw.githubusercontent.com/kpopmaker/fandex/music-archive/melon-weekly.json.gz';
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const archive = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8')) as {
      artists: string[];
      titles: string[];
      weeks: Record<string, number[]>;
    };
    const artistGroup = archive.artists.map((name) => matchChartArtist(name));
    melonWeeks = new Map();
    for (const [monday, packed] of Object.entries(archive.weeks)) {
      const week: MelonWeek = { points: {}, tracks: {} };
      for (let offset = 0; offset < packed.length; offset += 3) {
        const id = artistGroup[packed[offset + 1]];
        if (!id) continue;
        week.points[id] = (week.points[id] ?? 0) + (101 - packed[offset]);
        (week.tracks[id] ??= []).push([packed[offset], archive.titles[packed[offset + 2]]]);
      }
      melonWeeks.set(kstDay(Date.parse(`${monday.slice(0, 4)}-${monday.slice(4, 6)}-${monday.slice(6, 8)}T12:00:00+09:00`)), week);
    }
    return melonWeeks;
  } catch (error) {
    report.notes.push(`melon weekly archive unavailable: ${(error as Error).message}`);
    return null;
  }
}

// ─────────────────────── 써클차트 초동 기록(circle-archive 브랜치) ───────────────────────

type AlbumRelease = { day: number; first: number; title: string; versions: number };
let albumReleases: Map<string, AlbumRelease[]> | null = null;

async function loadAlbumReleases(): Promise<void> {
  try {
    const url =
      process.env.FANDEX_ALBUM_HISTORY_URL ??
      'https://raw.githubusercontent.com/kpopmaker/fandex/circle-archive/album-history.json.gz';
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const file = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8')) as AlbumHistoryFile;
    if (file.version !== 'album-history-v1') throw new Error(`version ${file.version}`);
    const byId = new Map<string, AlbumRelease[]>();
    for (const [id, group] of Object.entries(file.groups)) {
      const list = group.releases
        .map(([date, first, title, versions]) => ({
          day: kstDay(Date.parse(`${date}T12:00:00+09:00`)),
          first,
          title,
          versions,
        }))
        .filter((release) => Number.isFinite(release.day) && release.first > 0);
      if (list.length) byId.set(id, list);
    }
    albumReleases = byId;
    // 아카이브가 멈춰도 수집은 그대로 성공해 보여서 3주 동안 새 앨범이 0건인 걸 못 봤다(2026-11-29 QA).
    const newest = file.to ? Date.parse(`${file.to}T00:00:00+09:00`) : 0;
    const staleDays = newest ? Math.floor((NOW - newest) / DAY_MS) - 6 : 999;
    report.sources.circle = {
      status: staleDays > 14 ? 'partial' : 'ok',
      detail: `${byId.size}팀 / ${file.weekCount}주 (${file.from}~${file.to})`,
      staleDays,
    };
    if (staleDays > 14) report.notes.push(`circle archive stale: 마지막 주가 ${staleDays}일 전이에요`);
  } catch (error) {
    albumReleases = null;
    report.sources.circle = { status: 'skipped', detail: (error as Error).message.slice(0, 120) };
  }
}

/**
 * 그 날 기준으로 음반 점수가 가장 큰 발매를 고른다.
 * '가장 최근'이 아니라 '가장 큰 기여'로 고르는 이유는, 본 앨범 뒤에 나오는 특별판·재발매가
 * 몇백 장으로 차트에 다시 들어와 본 앨범을 덮어버리기 때문이다(에스파 LEMONADE Nemo판 8,287장).
 */
function pickAlbum(id: string, day: number): (AlbumRelease & { days: number; score: number }) | null {
  const list = albumReleases?.get(id);
  if (!list) return null;
  let best: (AlbumRelease & { days: number; score: number }) | null = null;
  for (const release of list) {
    if (release.day > day) continue;
    const days = day - release.day;
    const score = albumScore(release.first, days);
    if (score > 0 && (!best || score > best.score)) best = { ...release, days, score };
  }
  return best;
}

/** latest.json에 넣을 음반 근거(더보기에서 어떤 앨범 때문인지 보여준다) */
function albumPick(id: string): AlbumPick | undefined {
  const best = pickAlbum(id, kstDay(NOW));
  if (!best) return undefined;
  return { first: best.first, date: compactDate(best.day), title: best.title, versions: best.versions, days: best.days };
}

/** 날짜 번호 → YYYY-MM-DD(한국 시간) */
function compactDate(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/** 그 날이 속한 주의 월요일 날짜 번호(1970-01-01 목요일 = 0) */
function mondayOf(day: number): number {
  return day - ((day + 3) % 7);
}

/** 그 날의 멜론 주간 차트(그 주 차트가 아직 없으면 지난주) */
function melonWeekFor(day: number): MelonWeek | undefined {
  const monday = mondayOf(day);
  return melonWeeks?.get(monday) ?? melonWeeks?.get(monday - 7);
}

/** 1주 전 멜론 곡: 7~9일 전 실시간 기록이 있으면 그것, 없으면 지난주 멜론 주간 차트 */
function tracksWeekAgo(id: string): { tracks: Array<[number, string]>; label: string } | undefined {
  for (let back = 7; back <= 9; back += 1) {
    const day = state.trackDays?.[kstDateString(NOW - back * DAY_MS)];
    if (day) return { tracks: day[id] ?? [], label: '7일 전 실시간 차트' };
  }
  const lastWeek = melonWeeks?.get(mondayOf(kstDay(NOW)) - 7);
  return lastWeek ? { tracks: lastWeek.tracks[id] ?? [], label: '지난주 멜론 주간 차트' } : undefined;
}

const STORY_STOPWORDS = new Set(['기자', '뉴스', '오늘', '사진', '영상', '공개', '이번', '위해', '함께', '통해', '대한', '그룹', '멤버', '종합', '단독', '속보', '인터뷰', '현장', '근황', '화제']);
const PARTICLES = /(에서|으로|에게|까지|부터|이다|했다|한다|은|는|이|가|을|를|의|에|로|와|과|도|만|께)$/;

function storyTokens(title: string, names: string[]): Set<string> {
  const lowerNames = names.map((name) => name.toLowerCase());
  const tokens = title
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .toLowerCase()
    .split(/[^0-9a-z가-힣]+/)
    .map((token) => token.replace(PARTICLES, ''))
    .filter((token) => token.length >= 2 && !STORY_STOPWORDS.has(token) && !lowerNames.some((name) => name.includes(token) || token.includes(name)));
  return new Set(tokens);
}

/** 최근 7일 기사를 비슷한 제목끼리 묶어, 많이 보도된 이슈부터 */
function newsStories(group: Group): Array<{ title: string; url: string; count: number; latest: number }> {
  const articles = (state.newsTitles?.[group.id] ?? [])
    .filter(([, time]) => time > NOW - 7 * DAY_MS)
    .sort((a, b) => b[1] - a[1]);
  const clusters: Array<{ tokens: Set<string>; title: string; url: string; count: number; latest: number }> = [];
  for (const [, time, title, url] of articles) {
    const tokens = storyTokens(title, group.matchNames);
    const match = clusters.find((cluster) => {
      let shared = 0;
      for (const token of tokens) if (cluster.tokens.has(token)) shared += 1;
      const union = tokens.size + cluster.tokens.size - shared;
      return shared >= 3 || (union > 0 && shared / union >= 0.34);
    });
    if (match) match.count += 1;
    else clusters.push({ tokens, title, url, count: 1, latest: time });
  }
  return clusters
    .sort((a, b) => b.count - a.count || b.latest - a.latest)
    .slice(0, 5)
    .map(({ title, url, count, latest }) => ({ title, url, count, latest }));
}

function subscribersOf(id: string): number | null {
  return state.youtube?.byId[id]?.subscribers ?? null;
}


// ─────────────────────────── 원점수와 지수 ───────────────────────────

/**
 * 최근 days일 동안 flag가 붙은 기사 수(at 시점 기준).
 * 그 기간을 다 덮는 기사 기록이 없으면(기사가 너무 많은 그룹) 덮은 기간의 하루 평균으로 늘려 추정한다.
 */
/** 최근 24시간 차트 스냅샷을 남긴다(한 시간에 한 번 들어온다). */
function rememberChart(points: Record<string, number>): void {
  const kept = (state.chartRecent ?? []).filter((snap) => NOW - snap.at < CHART_WINDOW_MS);
  kept.push({ at: NOW, points });
  state.chartRecent = kept.slice(-CHART_SNAPSHOTS);
}

/**
 * 음원에 쓰는 차트 점수: 최근 24시간 스냅샷의 평균.
 * 2026-11-29 QA: 멜론 TOP100 구성이 새벽에 크게 바뀌어 한 시간 만에 음원이 20점씩 튀었고
 * (TXT −20.7, BTS −16.8), 모멘텀이 그 움직임을 3배로 키워 지수가 매일 밤 −1.5% 빠졌다가 아침에 돌아왔다.
 * 뉴스를 24시간 → 7일 평균으로 바꾼 것과 같은 이유다.
 */
function chartPointsOf(id: string): number {
  const snaps = state.chartRecent ?? [];
  const live = state.chart?.pointsById[id] ?? 0;
  if (snaps.length < 2) return live;
  const total = snaps.reduce((sum, snap) => sum + (snap.points[id] ?? 0), 0);
  return total / snaps.length;
}

function countTagged(id: string, flag: 'b' | 'c' | 'r', days: number, at = NOW): number {
  const from = state.coverageFrom?.[id];
  let day = kstDay(at);
  // 기사 기록이 시작되기 전 날짜(과거 복원)는 집계 기간이 다 덮이는 가장 이른 날 값으로 본다.
  // 예전에는 '기록 시작 +6일'을 썼는데, 기사가 많아 기록이 며칠뿐인 그룹(BTS 등)은 그 값에 고정됐다가
  // 실제 데이터와 만나는 날 지수가 계단처럼 튀었다(2026-11-20 수정).
  if (from !== undefined && from !== 0) {
    day = Math.max(day, Math.min(kstDay(NOW), kstDay(from) + days - 1));
  }
  const count = (state.tagged[id] ?? []).filter(
    (article) => article[flag] && article.d <= day && day - article.d < days,
  ).length;
  if (from === undefined || from === 0) return count;
  const coveredDays = Math.min(days, day - kstDay(from) + 1);
  if (coveredDays >= days || coveredDays < 1) return count;
  return Math.round((count * days) / coveredDays);
}

/**
 * at 시점까지 최근 7일 관련 기사 수. 기사 기록이 7일을 다 덮지 못하면(기사가 너무 많은 그룹) 덮은 기간으로 늘려 추정한다.
 * times를 주면 그 목록으로 센다(과거 복원).
 */
function newsWindowCount(id: string, days: number, at = NOW, times?: number[]): number {
  const list = times ?? (state.newsTimes?.[id] ?? []).map(([, time]) => time);
  const from = at - days * DAY_MS;
  const count = list.filter((time) => time > from && time <= at).length;
  const covered = state.coverageFrom?.[id];
  if (covered === undefined || covered === 0 || covered <= from) return count;
  const coveredDays = (at - covered) / DAY_MS;
  return coveredDays >= 1 ? Math.round((count * days) / coveredDays) : count;
}

function newsWeekCount(id: string, at = NOW, times?: number[]): number {
  return newsWindowCount(id, 7, at, times);
}

/** 원점수의 근거 숫자(METRIC_ORDER 순서) */
type Metrics = Record<(typeof METRIC_ORDER)[number], number | null>;

function liveMetrics(id: string): Metrics {
  const subscribers = subscribersOf(id);
  return {
    chartPoints: state.chart?.pointsById[id] ?? 0,
    news7d: newsWeekCount(id),
    brand30d: countTagged(id, 'b', SHORT_DAYS),
    comeback30d: countTagged(id, 'c', SHORT_DAYS),
    risk30d: countTagged(id, 'r', SHORT_DAYS),
    brand90d: countTagged(id, 'b', LONG_DAYS),
    comeback90d: countTagged(id, 'c', LONG_DAYS),
    risk90d: countTagged(id, 'r', LONG_DAYS),
    news30d: newsWindowCount(id, 30),
    news90d: newsWindowCount(id, LONG_DAYS),
    viewsM: viewsOf(id) ? Math.round(viewsOf(id)! / 1_000_000) : null,
    subscribersK: subscribers ? Math.round(subscribers / 1000) : null,
    albumFirstK: pickAlbum(id, kstDay(NOW)) ? Math.round(pickAlbum(id, kstDay(NOW))!.first / 1000) : null,
  };
}

function packMetrics(byId: Record<string, Metrics>): number[] {
  const packed: number[] = [];
  for (const id of history.ids) {
    const metrics = byId[id];
    for (const key of METRIC_ORDER) packed.push(metrics?.[key] ?? -1);
  }
  return packed;
}

function ensureIds(): void {
  for (const group of GROUPS) {
    if (!history.ids.includes(group.id)) history.ids.push(group.id);
  }
}

function rawAt(entry: HistoryEntry, id: string): RawScores | null {
  const index = history.ids.indexOf(id);
  const offset = index * VARIABLE_ORDER.length;
  if (index < 0 || entry.r[offset] === undefined || entry.r[offset] < 0) return null;
  return unpackRaw(entry.r, offset);
}

/** 7일 전과 가장 가까운 기록. 최소 24시간 전 기록이 없으면 null. */
function baselineEntry(): HistoryEntry | null {
  const target = SLOT_TIME - 7 * DAY_MS;
  const candidates = [...history.hourly, ...history.daily].filter((entry) => entry.t <= SLOT_TIME - DAY_MS);
  if (!candidates.length) return null;
  return candidates.reduce((best, entry) =>
    Math.abs(entry.t - target) < Math.abs(best.t - target) ? entry : best,
  );
}

function computeRaw(): Record<string, RawScores> {
  const baseline = baselineEntry();
  const result: Record<string, RawScores> = {};
  for (const group of GROUPS) {
    const newsMonth = newsWindowCount(group.id, SHORT_DAYS);
    const comebackMonth = countTagged(group.id, 'c', SHORT_DAYS);
    const brandMonth = countTagged(group.id, 'b', SHORT_DAYS);
    const raw: RawScores = {
      musicAlbum: musicScore(chartPointsOf(group.id), viewsOf(group.id)),
      newsIssue: newsScore(
        newsWeekCount(group.id),
        newsMonth,
        newsWindowCount(group.id, LONG_DAYS),
        comebackMonth,
        brandMonth,
      ),
      snsFandom: fandomScore(subscribersOf(group.id), viewsOf(group.id)),
      brandFit: articleScore('brand', brandMonth, countTagged(group.id, 'b', LONG_DAYS)),
      comebackActivity: articleScore('comeback', comebackMonth, countTagged(group.id, 'c', LONG_DAYS)),
      growthMomentum: 50,
      riskAdjustment: riskScore(countTagged(group.id, 'r', SHORT_DAYS), newsMonth),
      // 아카이브가 3년치를 덮으므로 '차트에 든 앨범 없음'은 모르는 게 아니라 측정된 사실이다 → 최저 1점.
      albumSales: albumReleases ? (pickAlbum(group.id, kstDay(NOW))?.score ?? MIN_RAW) : 0,
    };
    raw.growthMomentum = momentumScore(raw, baseline ? rawAt(baseline, group.id) : null);
    result[group.id] = withMinimum(raw);
  }
  return result;
}

function computeIndex(raws: Record<string, RawScores>) {
  const prices: Record<string, number> = {};
  const floats: Record<string, number> = {};
  for (const group of GROUPS) {
    prices[group.id] = priceFromRaw(raws[group.id]);
    floats[group.id] = fanFloat(subscribersOf(group.id));
  }

  // 팬덤 규모나 종목 구성이 바뀌어도 지수가 튀지 않게 제수를 조정한다(주가지수와 같은 방식).
  const previousIds = Object.keys(state.prevPrices);
  if (state.divisor !== null && previousIds.length) {
    const oldCap = previousIds.reduce(
      (sum, id) => sum + state.prevPrices[id] * (state.prevFloats[id] ?? 0),
      0,
    );
    const newCapAtOldPrices = GROUPS.reduce(
      (sum, group) => sum + (state.prevPrices[group.id] ?? prices[group.id]) * floats[group.id],
      0,
    );
    if (oldCap > 0 && Math.abs(newCapAtOldPrices / oldCap - 1) > 1e-9) {
      state.divisor *= newCapAtOldPrices / oldCap;
      report.notes.push('divisor adjusted for float or membership change');
    }
  }

  const totalCap = GROUPS.reduce((sum, group) => sum + prices[group.id] * floats[group.id], 0);
  if (state.divisor === null) state.divisor = totalCap / 1000;
  const kmi = totalCap / state.divisor;

  state.prevPrices = prices;
  state.prevFloats = floats;
  return { prices, floats, kmi, totalCap };
}

function upsert(list: HistoryEntry[], entry: HistoryEntry, bucket: (time: number) => number): void {
  const last = list[list.length - 1];
  if (last && bucket(last.t) === bucket(entry.t)) list[list.length - 1] = entry;
  else list.push(entry);
}

function appendHistory(raws: Record<string, RawScores>, kmi: number, metrics: Record<string, Metrics>): void {
  ensureIds();
  const packed: number[] = [];
  for (const id of history.ids) {
    const raw = raws[id];
    if (raw) packed.push(...packRaw(raw));
    else packed.push(...VARIABLE_ORDER.map(() => -1));
  }
  const entry: HistoryEntry = { t: SLOT_TIME, k: Math.round(kmi * 100) / 100, r: packed };

  upsert(history.recent, entry, (time) => Math.floor(time / SLOT_MS));
  upsert(history.hourly, entry, (time) => Math.floor(time / HOUR_MS));
  upsert(history.daily, { ...entry, m: packMetrics(metrics) }, kstDay);

  history.recent = history.recent.filter((item) => item.t > SLOT_TIME - 49 * HOUR_MS);
  history.hourly = history.hourly.filter((item) => item.t > SLOT_TIME - 36 * DAY_MS);
}

// ─────────────────────────── 실행 ───────────────────────────

// ─────────────────────────── 과거 복원(새 기준으로 처음 시작할 때 한 번) ───────────────────────────

function dayStart(day: number): number {
  return day * DAY_MS - KST_OFFSET_MS;
}

function dayCompact(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10).replace(/-/g, '');
}

/**
 * 지난 BACKFILL_DAYS일의 하루 마감 기록을 만든다.
 * - 뉴스·브랜드·활동·조정: 깊게 받은 네이버 기사로 그날 기준 다시 센다.
 * - 음원: 멜론은 지난 날짜 차트를 주지 않아 벅스 일간 차트(그날 기준)를 쓴다.
 * - SNS/팬덤·팬덤 규모: Last.fm·유튜브는 과거 값을 주지 않아 현재 값을 쓴다.
 * 기사가 너무 많아 그날까지 거슬러 가지 못한 그룹의 24시간 기사 수는 가장 가까운 복원 가능한 날 값을 쓴다.
 */
async function backfillDaily(): Promise<void> {
  const today = kstDay(NOW);
  const days = Array.from({ length: BACKFILL_DAYS }, (_, index) => today - BACKFILL_DAYS + index);
  ensureIds();

  const chartByDay = new Map<number, Record<string, number>>();
  const chartFailures: string[] = [];
  // 과거 음원은 멜론 주간 TOP100(그 날이 속한 주). 기록을 못 받으면 예전처럼 벅스 일간 차트.
  const weeks = await loadMelonWeeks();
  const chartSource = weeks ? 'melon-weekly' : 'bugs-daily';
  if (weeks) {
    for (const day of days) {
      const week = melonWeekFor(day);
      if (week) chartByDay.set(day, week.points);
      else chartFailures.push(`${dayCompact(day)} no melon week`);
    }
  }
  for (const day of weeks ? [] : days) {
    const attempts: string[] = [];
    try {
      const html = await fetchHtml(`https://music.bugs.co.kr/chart/track/day/total?chartdate=${dayCompact(day)}`, attempts);
      const rows = parseBugs(html);
      if (rows.length < 50) throw new Error(`rows ${rows.length}`);
      chartByDay.set(day, chartEntries(rows).pointsById);
    } catch (error) {
      chartFailures.push(`${dayCompact(day)} ${(error as Error).message} ${attempts.join(',')}`);
    }
    await sleep(300);
  }

  // 그날 24시간 기사 수(정확히 셀 수 있으면 숫자, 아니면 null). 30일 평균을 내려고 복원 첫날 29일 전부터 센다.
  const LEAD = 29;
  const countDays = Array.from({ length: days.length + LEAD }, (_, index) => days[0] - LEAD + index);
  const newsByDay = new Map<string, number[]>();
  const imputed: string[] = [];
  for (const group of GROUPS) {
    const times = deepNewsTimes.get(group.id);
    const from = state.coverageFrom?.[group.id] ?? NOW;
    const counts = countDays.map((day) => {
      const end = dayStart(day + 1);
      if (!times || (from !== 0 && from > end - DAY_MS)) return null;
      return times.filter((time) => time > end - DAY_MS && time <= end).length;
    });
    // 앞쪽 빈 날은 가장 가까운 셀 수 있는 날 값으로
    const firstKnown = counts.findIndex((count) => count !== null);
    const imputedDays = Math.max(0, firstKnown - LEAD);
    if (imputedDays > 0) imputed.push(`${group.id}:${imputedDays}d`);
    newsByDay.set(
      group.id,
      counts.map((count) => count ?? (firstKnown >= 0 ? (counts[firstKnown] ?? 0) : 0)),
    );
  }
  /** 복원 dayIndex일까지 최근 days일 기사 수 */
  const windowNews = (id: string, dayIndex: number, days: number) => {
    const counts = newsByDay.get(id) ?? [];
    const end = dayIndex + LEAD + 1;
    // 앞쪽(start < 0)을 자르지 않으면 JS가 배열 끝에서부터 세어 빈 구간이 돼 0이 나온다.
    // 그래서 90일 집계가 복원 앞 60일 동안 0이었다가 한 번에 튀었다(2026-11-20 수정).
    const start = Math.max(0, end - days);
    const sum = counts.slice(start, end).reduce((total, count) => total + count, 0);
    const covered = end - start;
    // 그만큼의 기록이 없는 앞 구간은 받은 기간의 하루 평균으로 늘려 추정한다.
    return covered >= days ? sum : Math.round((sum * days) / Math.max(1, covered));
  };
  const weekNews = (id: string, dayIndex: number) => windowNews(id, dayIndex, 7);

  const entries: HistoryEntry[] = [];
  const rawsByDay: Array<Record<string, RawScores>> = [];
  const subscribersK = (id: string) => (subscribersOf(id) ? Math.round(subscribersOf(id)! / 1000) : null);
  days.forEach((day, dayIndex) => {
    const at = dayStart(day + 1) - 1;
    // 벅스 차트를 못 받은 날은 가장 가까운 앞날 차트를 쓴다.
    let chart = chartByDay.get(day);
    for (let back = 1; !chart && back <= dayIndex; back += 1) chart = chartByDay.get(day - back);
    for (let ahead = 1; !chart && ahead < days.length - dayIndex; ahead += 1) chart = chartByDay.get(day + ahead);

    const raws: Record<string, RawScores> = {};
    const metrics: Record<string, Metrics> = {};
    for (const group of GROUPS) {
      metrics[group.id] = {
        chartPoints: chart?.[group.id] ?? 0,
        news7d: weekNews(group.id, dayIndex),
        brand30d: countTagged(group.id, 'b', 30, at),
        comeback30d: countTagged(group.id, 'c', SHORT_DAYS, at),
        risk30d: countTagged(group.id, 'r', SHORT_DAYS, at),
        brand90d: countTagged(group.id, 'b', LONG_DAYS, at),
        comeback90d: countTagged(group.id, 'c', LONG_DAYS, at),
        risk90d: countTagged(group.id, 'r', LONG_DAYS, at),
        news30d: windowNews(group.id, dayIndex, 30),
        news90d: windowNews(group.id, dayIndex, LONG_DAYS),
        viewsM: viewsOf(group.id) ? Math.round(viewsOf(group.id)! / 1_000_000) : null,
        subscribersK: subscribersK(group.id),
        albumFirstK: pickAlbum(group.id, day) ? Math.round(pickAlbum(group.id, day)!.first / 1000) : null,
      };
      const newsMonth = windowNews(group.id, dayIndex, SHORT_DAYS);
      const comebackMonth = countTagged(group.id, 'c', SHORT_DAYS, at);
      const brandMonth = countTagged(group.id, 'b', SHORT_DAYS, at);
      const raw: RawScores = {
        musicAlbum: musicScore(chart?.[group.id] ?? 0, viewsOf(group.id)),
        newsIssue: newsScore(
          weekNews(group.id, dayIndex),
          newsMonth,
          windowNews(group.id, dayIndex, LONG_DAYS),
          comebackMonth,
          brandMonth,
        ),
        snsFandom: fandomScore(subscribersOf(group.id), viewsOf(group.id)),
        brandFit: articleScore('brand', brandMonth, countTagged(group.id, 'b', LONG_DAYS, at)),
        comebackActivity: articleScore('comeback', comebackMonth, countTagged(group.id, 'c', LONG_DAYS, at)),
        growthMomentum: 50,
        riskAdjustment: riskScore(countTagged(group.id, 'r', SHORT_DAYS, at), newsMonth),
        albumSales: albumReleases ? (pickAlbum(group.id, day)?.score ?? MIN_RAW) : 0,
      };
      const weekAgo = rawsByDay[dayIndex - 7]?.[group.id] ?? null;
      raw.growthMomentum = momentumScore(raw, weekAgo);
      raws[group.id] = withMinimum(raw);
    }
    rawsByDay.push(raws);

    const packed: number[] = [];
    for (const id of history.ids) packed.push(...(raws[id] ? packRaw(raws[id]) : VARIABLE_ORDER.map(() => -1)));
    entries.push({ t: dayStart(day + 1) - SLOT_MS, k: 0, r: packed, m: packMetrics(metrics), b: 1 });
  });

  // 지수 기준: 복원 첫날 마감 = 1,000
  const floats = Object.fromEntries(
    GROUPS.map((group) => [group.id, fanFloat(subscribersOf(group.id))]),
  );
  const capOf = (raws: Record<string, RawScores>) =>
    GROUPS.reduce((sum, group) => sum + priceFromRaw(raws[group.id]) * floats[group.id], 0);
  state.divisor = capOf(rawsByDay[0]) / 1000;
  entries.forEach((entry, index) => {
    entry.k = Math.round((capOf(rawsByDay[index]) / state.divisor!) * 100) / 100;
  });

  history.daily = entries;
  history.hourly = [];
  history.recent = [];
  history.startedAt = entries[0].t;

  report.backfill = {
    days: BACKFILL_DAYS,
    from: dayCompact(days[0]),
    to: dayCompact(days[days.length - 1]),
    chartSource,
    chartDays: chartByDay.size,
    chartFailures: chartFailures.slice(0, 20),
    newsImputed: imputed,
    kmi: entries.map((entry) => entry.k),
  };
}

async function main() {
  await Promise.all([
    refreshNews(),
    refreshChart(),
    refreshYoutube(),
    loadMelonWeeks(),
    loadAlbumReleases(),
  ]);

  // 첫 기록은 지수 기준(1,000)이 되므로, 뉴스·차트·Last.fm이 모두 있어야만 만든다.
  if (state.divisor === null && (!state.news || !state.chart || (YOUTUBE_KEY && !state.youtube))) {
    // 지수 기준은 만들지 않되, 다음 실행이 다시 받지 않도록 상태와 진단 리포트는 남긴다.
    report.notes.push('waiting for all sources before the first snapshot');
    // 과거 복원은 깊게 받은 기사가 필요하므로, 다음 실행이 다시 깊게 받도록 범위 기록을 지운다.
    delete state.coverageFrom;
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, 'state.json.gz'), gzipSync(JSON.stringify(state)));
    writeFileSync(join(OUT_DIR, 'run-report.json'), JSON.stringify(report, null, 1));
    writeFileSync(join(OUT_DIR, 'vercel.json'), JSON.stringify({ git: { deploymentEnabled: false } }));
    console.log(JSON.stringify(report.sources));
    return;
  }

  // 새 기준으로 처음 시작하면 지난 기록부터 만든다.
  if (state.divisor === null && history.daily.length === 0 && BACKFILL_DAYS > 0 && deepNewsTimes.size) {
    await backfillDaily();
  }

  const raws = computeRaw();
  const { floats, kmi } = computeIndex(raws);
  const metrics = Object.fromEntries(GROUPS.map((group) => [group.id, liveMetrics(group.id)]));
  appendHistory(raws, kmi, metrics);

  const latest: LatestFile = {
    version: MARKET_DATA_VERSION,
    asOf: SLOT_TIME,
    generatedAt: NOW,
    kmi,
    startedAt: history.startedAt,
    groups: Object.fromEntries(
      GROUPS.map((group) => [
        group.id,
        {
          raw: packRaw(raws[group.id]),
          float: Math.round(floats[group.id] * 10000) / 10000,
          subscribers: subscribersOf(group.id),
          news24h: state.news?.byId[group.id]?.count ?? 0,
          news7d: metrics[group.id].news7d ?? 0,
          chartPoints: state.chart?.pointsById[group.id] ?? 0,
          brand30d: metrics[group.id].brand30d ?? 0,
          comeback30d: metrics[group.id].comeback30d ?? 0,
          risk30d: metrics[group.id].risk30d ?? 0,
          brand90d: metrics[group.id].brand90d ?? 0,
          comeback90d: metrics[group.id].comeback90d ?? 0,
          risk90d: metrics[group.id].risk90d ?? 0,
          news30d: metrics[group.id].news30d ?? 0,
          news90d: metrics[group.id].news90d ?? 0,
          views: viewsOf(group.id),
          stories: newsStories(group),
          tracksWeekAgo: tracksWeekAgo(group.id)?.tracks,
          tracksWeekAgoLabel: tracksWeekAgo(group.id)?.label,
          headlines: state.news?.byId[group.id]?.headlines ?? [],
          examples: {
            brand: state.examples?.[group.id]?.b ?? [],
            comeback: state.examples?.[group.id]?.c ?? [],
            risk: state.examples?.[group.id]?.r ?? [],
          },
          album: albumPick(group.id),
        },
      ]),
    ),
    chart: (state.chart?.entries ?? []).filter((entry) => entry.artistId),
    sourceTimes: {
      naver: state.news?.at ?? null,
      chart: state.chart?.at ?? null,
      youtube: state.youtube?.date ?? null,
    },
  };

  report.summary = {
    groups: GROUPS.length,
    kmi: Math.round(kmi * 100) / 100,
    historyRecent: history.recent.length,
    historyHourly: history.hourly.length,
    historyDaily: history.daily.length,
    groupsWithNews: Object.values(latest.groups).filter((group) => group.news24h > 0).length,
    groupsOnChart: Object.values(latest.groups).filter((group) => group.chartPoints > 0).length,
    groupsWithSubscribers: Object.values(latest.groups).filter((group) => group.subscribers).length,
    topNews: Object.entries(latest.groups)
      .sort((a, b) => b[1].news24h - a[1].news24h)
      .slice(0, 15)
      .map(([id, group]) => `${id}:${group.news24h}`),
  };

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, 'latest.json'), JSON.stringify(latest));
  writeFileSync(join(OUT_DIR, 'history.json.gz'), gzipSync(JSON.stringify(history)));
  writeFileSync(join(OUT_DIR, 'state.json.gz'), gzipSync(JSON.stringify(state)));
  writeFileSync(join(OUT_DIR, 'run-report.json'), JSON.stringify(report, null, 1));
  // 데이터 브랜치에 푸시할 때 Vercel이 빌드하지 않도록.
  writeFileSync(join(OUT_DIR, 'vercel.json'), JSON.stringify({ git: { deploymentEnabled: false } }));
  writeFileSync(
    join(OUT_DIR, 'README.md'),
    '# FANDEX market data\n\n15분마다 `scripts/market/collect.ts`가 다시 만드는 자동 생성 브랜치예요. 손으로 고치지 마세요.\n',
  );

  console.log(JSON.stringify(report.summary));
  console.log(JSON.stringify(report.sources));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
