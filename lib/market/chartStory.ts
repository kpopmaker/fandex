// 가격 차트 아래에 "이 차트가 왜 이렇게 나왔는지"를 한 덩어리로 설명한다.
// 기간 시작·끝의 변수 원점수를 비교해 가장 크게 가격을 움직인 변수를 찾고,
// 그 변수의 실제 근거(멜론 곡, 앨범 초동, 이슈, 기사)를 붙인다.

import type { LatestGroup } from './dataFiles';
import { priceFromRaw } from './formula';
import type { RawVariablePoints, SeriesPoint, VariableSeriesPoint } from './types';
import { ENABLED_VARIABLES, getVariable, type VariableId } from './variables';

export type ChartStory = {
  /** 기간 전체 방향 한 줄 */
  lead: string;
  /** 왜 그렇게 움직였는지 */
  reasons: string[];
  /** 읽을 때 같이 알아야 할 것 */
  notes: string[];
};

function round(value: number, digits = 1): string {
  return value.toLocaleString('ko-KR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function price(value: number): string {
  return value.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function signedPoint(value: number): string {
  return `${value > 0 ? '+' : '−'}${round(Math.abs(value))}점`;
}

function dayLabel(time: number): string {
  const date = new Date(time);
  return `${date.getMonth() + 1}월 ${date.getDate()}일`;
}

function quote(text: string, max = 24): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return `'${clean.length > max ? `${clean.slice(0, max)}…` : clean}'`;
}

/** 그 변수가 왜 움직였는지, 실제 근거를 한 조각으로 */
function causeOf(id: VariableId, up: boolean, group: LatestGroup, tracks: { rank: number; title: string }[]): string {
  switch (id) {
    case 'musicAlbum': {
      if (tracks.length) {
        const top = tracks.reduce((best, track) => (track.rank < best.rank ? track : best));
        return up
          ? `멜론 TOP100에 ${quote(top.title)}(${top.rank}위)${tracks.length > 1 ? ` 등 ${tracks.length}곡` : ''}이 올라 있어요`
          : `멜론 TOP100 순위가 내려왔어요(지금 ${quote(top.title)} ${top.rank}위)`;
      }
      return up ? '누적 재생·조회가 쌓였어요' : '멜론 TOP100에 든 곡이 빠졌어요';
    }
    case 'albumSales': {
      const album = group.album;
      if (!album) return '최근 3년 동안 차트에 든 앨범이 없어요';
      return up
        ? `${quote(album.title)} 초동 ${album.first.toLocaleString('ko-KR')}장이 새로 잡혔어요`
        : `${quote(album.title)} 발매가 ${album.days}일 지나 앨범 효과가 옅어졌어요`;
    }
    case 'newsIssue': {
      // 늘어난 이유는 지금 올라온 이슈로 설명되지만, 줄어든 이유는 '지금 기사'로 설명할 수 없다.
      const story = group.stories?.[0];
      if (up && story) return `${quote(story.title, 28)} 같은 소식이 돌며 기사량이 늘었어요`;
      return up ? '관련 기사량이 늘었어요' : '관련 기사량이 줄어 조용해졌어요';
    }
    case 'snsFandom':
      return up ? '청취자·구독자가 늘었어요' : '청취자·구독자 수가 줄었어요';
    case 'riskAdjustment': {
      const article = group.examples?.risk?.[0];
      if (up && article) return `${quote(article.title, 28)} 같은 기사가 늘어 점수를 깎았어요`;
      return up ? '부정 키워드 기사 비율이 올랐어요' : '부정 키워드 기사 비율이 내려 깎이는 폭이 작아졌어요';
    }
    case 'growthMomentum':
      return `다른 변수들이 7일 전보다 ${up ? '올라' : '내려'} 모멘텀이 같이 움직였어요`;
    default:
      return '';
  }
}

function rawAt(point: VariableSeriesPoint): RawVariablePoints {
  const { time: _time, ...raw } = point;
  return raw as RawVariablePoints;
}

export function buildChartStory(input: {
  periodLabel: string;
  points: SeriesPoint[];
  variables: VariableSeriesPoint[];
  group: LatestGroup;
  chartTracks: { rank: number; title: string }[];
  /** 과거 복원 기록이 섞인 기간인지 */
  hasBackfill?: boolean;
}): ChartStory | null {
  const { periodLabel, points, variables, group, chartTracks } = input;
  if (points.length < 2) return null;

  const first = points[0];
  const last = points[points.length - 1];
  const rate = first.value > 0 ? last.value / first.value - 1 : 0;
  const direction = rate > 0 ? '올랐어요' : '내렸어요';
  const lead =
    Math.abs(rate) < 0.005
      ? `${periodLabel} 동안 ${price(last.value)}으로 거의 그대로예요(${round(rate * 100, 2)}%).`
      : `${periodLabel} 동안 ${price(first.value)}에서 ${price(last.value)}으로 ${round(Math.abs(rate) * 100, 2)}% ${direction}.`;

  const reasons: string[] = [];
  const notes: string[] = [];

  if (variables.length >= 2) {
    const startRaw = rawAt(variables[0]);
    const endRaw = rawAt(variables[variables.length - 1]);
    // 변수 하나만 그 기간 값으로 바꿨을 때 가격이 얼마나 달라지는지로 영향을 잰다.
    const moved = ENABLED_VARIABLES.map((variable) => {
      const delta = endRaw[variable.id] - startRaw[variable.id];
      const onlyThis = { ...startRaw, [variable.id]: endRaw[variable.id] };
      const effect = priceFromRaw(onlyThis) - priceFromRaw(startRaw);
      return { id: variable.id, delta, effect };
    })
      .filter((item) => Math.abs(item.delta) >= 0.5)
      .sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));

    for (const item of moved.slice(0, 2)) {
      const variable = getVariable(item.id);
      const up = item.delta > 0;
      const cause = causeOf(item.id, up, group, chartTracks);
      reasons.push(
        `${variable.label} ${signedPoint(item.delta)}${cause ? ` — ${cause}` : ''}. 가격을 약 ${price(
          Math.abs(item.effect),
        )} ${item.effect > 0 ? '올렸어요' : '내렸어요'}.`,
      );
    }
    if (!moved.length) {
      reasons.push('이 기간에는 크게 움직인 변수가 없어요. 점수를 만드는 숫자들이 거의 그대로였어요.');
    }
  }

  // 기간 안에서 가장 큰 한 걸음
  let biggest: { rate: number; time: number } | null = null;
  for (let index = 1; index < points.length; index += 1) {
    const before = points[index - 1].value;
    if (before <= 0) continue;
    const step = points[index].value / before - 1;
    if (!biggest || Math.abs(step) > Math.abs(biggest.rate)) biggest = { rate: step, time: points[index].time };
  }
  if (biggest && Math.abs(biggest.rate) >= 0.02) {
    notes.push(
      `가장 큰 움직임은 ${dayLabel(biggest.time)} ${biggest.rate > 0 ? '+' : '−'}${round(
        Math.abs(biggest.rate) * 100,
        1,
      )}%였어요.`,
    );
  }
  if (input.hasBackfill) {
    notes.push('이 기간 앞부분은 과거 복원 기록이라 청취자·구독자는 현재 값으로 채워져 있어요.');
  }

  return { lead, reasons, notes };
}
