<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# FANDEX 작업 기준 (2026-10-20부터)

## 제품
K-pop 아이돌 그룹을 주식처럼 보여주는 플랫폼. 7개 변수로 그룹별 FANDEX 가격을 만들고,
시가총액식 K-pop 종합지수(KMI)를 낸다. 투자 상품이 아니라는 고지를 항상 유지한다.

- **홈 `/`**: KMI 값과 선 차트(기간 선택) → 아래로 주요 뉴스 Top 10, 종합 Top 5, 급상승 Top 5
- **랭킹 `/ranking`**: 1~100위. 드롭다운으로 기준(종합/급상승/급하락/팬캡/변수별), 기간(1일/1주/1달), 그룹(전체/보이/걸/혼성), 세대(1~5세대), 오름·내림차순
- **아티스트 `/artists`, `/artists/[id]`**: 검색, 가격 선 차트(기본 1주, 1일~1년), 변수별 분석과 변수 차트
- **비교 `/compare?ids=a,b,c`**: 최대 3팀 수익률·가격 차트와 변수 비교
- 산정 방식(`/methodology`)은 사용자 요청으로 2026-11-07 메뉴와 페이지 모두 숨겼다. 그 밖의 예전 페이지도 `page.hidden.tsx`로 숨겨 두었다(라우트에서 빠짐). `youtube-analytics-evidence`, `privacy`, `terms`는 Google API 심사·약관용으로 유지.

## 데이터와 계산
- 대상: `data/market/universe.json` — 활동 중인 그룹 188팀(솔로 제외, 원본 177팀 + build-universe.mts의 EXTRA_GROUPS 11팀). 세대는 데뷔연도로 1(~2002)·2(2003~2011)·3(2012~2017)·4(2018~2022)·5(2023~). 원본은 `app/data/v4/artistUniverse.ts`, 다시 만들 때 `npx tsx scripts/market/build-universe.mts`.
- 수집: Render 크론(매시 17분)이 `naver-news-blob-only-recurring-production-v1.yml`을 부르고, 그게 `market-collect.yml`(loop_minutes=52)을 불러 약 52분 동안 15분 구간마다 `scripts/market/collect.ts` 실행(그동안 4분마다 사이트 `/api/health`를 불러 Render 무료 서버가 잠들지 않게 함 — 잠들면 깨어나지 못하고 멈추는 일이 2026-11-07·08 두 번 있었다)(GitHub 스케줄은 자주 건너뛰어 매시 5분 예비용만 둠) → `market-data` 브랜치(latest.json, history.json.gz, run-report.json)를 통째로 새로 올린다. 네이버 뉴스 30분, 멜론 TOP100 1시간(Node가 끊기면 curl), 유튜브 하루 1번.
- 과거 복원: 새 기준(DATA_EPOCH 변경)으로 처음 도는 실행이 그룹별 기사를 깊게(복원 기간+31일, 최대 1,000건) 받고 지난 90일(BACKFILL_DAYS, 2026-11-08 사용자 요청) 일별 마감 기록을 만든다. 과거 음원은 멜론 주간 TOP100(`music-archive` 브랜치, 그 날이 속한 주 차트)으로 실시간 멜론과 기준을 맞춘다(2026-11-12, 벅스 일간은 429로 막혀 기록을 못 받을 때만 대체). 구독자·누적 조회는 현재 값. 더보기의 '1주 전 곡'은 7일 전 실시간 기록이 없으면 지난주 멜론 주간 차트. 기사가 너무 많아 거슬러 가지 못한 날의 24시간 기사 수는 가장 가까운 날 값. 결과 요약은 run-report.json의 backfill. 복원 구간의 90일 집계는 앞쪽 기록이 모자라면 받은 기간의 하루 평균으로 늘려 추정한다(2026-11-20: 구간 계산이 음수로 잘려 앞 60일이 0이었다가 10/18에 지수가 +3% 튀던 것을 고침).
- 브랜드·활동·조정 집계는 그룹별 기사 범위(state.coverageFrom)보다 기간이 길면 하루 평균으로 늘려 추정한다. 기사 범위보다 앞선 복원 날짜는 **집계 기간이 다 덮이는 가장 이른 날**(없으면 오늘) 값을 쓴다 — 2026-11-20: 예전엔 '기록 시작 +6일'이라 기사가 많아 기록이 며칠뿐인 그룹(BTS 등)이 그 값에 고정됐다가 실제 데이터와 만나는 날 지수가 −2.7% 튀었다. 처음 보는 그룹은 자동으로 깊게 받는다.
- 뉴스/이슈 점수는 최근 7일 관련 기사 수의 하루 평균(하루 300건 = 100점). 24시간 기사 수로 하면 하루 한두 건에 가격이 크게 출렁여서 2026-11-08 바꿨다(하루 10% 넘는 변동 20%→약 4%). 모멘텀은 그 점수들로 7일 전과 비교. 홈 '주요 뉴스'와 대표 기사는 여전히 24시간 기준.
- 아티스트 상세 '더보기'(2026-11-12 '원인' 중심으로): `lib/market/explain.ts`가 점수가 어떤 곡(멜론 곡별 순위·1주 전 대비 신규/상승/차트 아웃, `tracksWeekAgo`)·이슈(최근 7일 비슷한 제목끼리 묶은 `stories`)·기사(키워드 꼬리표가 붙은 `examples`) 때문에 나왔는지 먼저 보여주고, 계산 방법은 접어 둔다. 근거 숫자는 history daily의 `m`(METRIC_ORDER). 과거 복원 기록은 `b: 1`.
- 차트·등락률은 데뷔일부터(`artists.ts`의 debutAt, 날짜가 없으면 데뷔연도 1월 1일). 데뷔 전 기록은 숨긴다.
- 장기 음원 기록: `music-archive.yml`(매일 + `music-archive-run` 브랜치 푸시)이 `scripts/market/music-archive.ts`로 멜론 주간 TOP100을 모아 `music-archive` 브랜치(melon-weekly.json.gz 원본, music-history.json.gz 그룹별 주간 차트 점수, report.json)에 쌓는다. 2026-11-09 사용자 요청으로 벅스 대신 멜론 기준. 멜론은 `chart/week/index.htm?startDay=&endDay=`로 2016-12-26 주부터만 주고, 지난 일간 차트(`chart/day`는 날짜를 무시)와 차트 파인더(`chart/search`, 406)는 막혀 있다. 30년 전 기록은 출처가 없고(네이버 뉴스 API는 최근 1,000건, 팬덤은 과거 기록 없음) 그래서 FANDEX 가격은 90일, 음원만 장기로 보여준다. 네이버 데이터랩(2016~ 검색 추이)은 앱에 권한이 없어 401.
- 뉴스: 제목에 그룹명이 없고 3팀 이상 나열된 기사(라인업·수상 명단)는 빼고, 대표 기사는 제목에 그룹명이 있는 기사만 쓴다.
- **Last.fm 제거 → 유튜브 기준(2026-12-09, DATA_EPOCH 18)**: Last.fm이 12-01부터 읽기 메서드 전부에 **API 키 소유자의 Pro 구독**을 요구하기 시작했다(HTTP 403, `error 33` "Pro Required"; 스크로블·로그인만 무료). 키는 정상인데 188팀 전부 실패해 12-01 값이 조용히 고정돼 있었고, 사용자 결정으로 **Last.fm을 계산에서 완전히 뺐다**. ①팬덤 = 공식 유튜브 구독자 점수와 누적 조회 점수의 평균(`fandomScore(subscribers, views)`). ②음원 차트 밖 바닥값 = 누적 조회 점수의 45%(상한 35점). ③팬캡 유통물량 = 구독자/10만(`fanFloat(subscribers)`) — 예전엔 청취자와 평균이라 팬캡 총합이 약 2배로 커졌지만 제수가 다시 잡히므로 지수는 연속이다. ④`SCORE_CALIBRATION` 17.6 → **16.8**(188팀 실데이터 재측정: 보정 전 중위 33.2점 → 중위 50점/가격 100, p5 30.7·p95 81.2, 가격 43~266). ⑤`METRIC_ORDER`에서 listenersK·playcountK를 빼고 `MARKET_DATA_VERSION`을 **v2**로 올렸다 — 예전 기록을 그대로 읽으면 구독자 자리에 청취자가 들어가 **틀린 숫자를 보여주기 때문**이다. 버전을 올리면 새 수집이 끝날 때까지 사이트가 '데이터 없음'이 되므로, 배포 직후 market-collect를 수동으로 돌려 공백을 줄인다. ⑥수집기에서 Last.fm 호출·상태·`LASTFM_NAME_OVERRIDES`를 지우고, **기준점 생성 조건에서도 뺐다**(안 빼면 기준점이 영원히 안 만들어진다). universe.json의 `lastfmName`은 데이터라 남아 있다(안 쓴다). **주의**: 공식 채널이 확인되지 않은 15팀(buzz·seeya·ioi·thenuts·lucy·peppertones·kara·csr·secret·tunexx·saymyname·vixx·dxmon·trendz·infinite)은 팬덤이 '기록 없음'(0)이 되어 평균에서 빠지고 팬캡이 최저값(0.1)으로 내려간다. VIXX·INFINITE·KARA처럼 실제로 채널이 있는 팀은 `youtube-resolve` 브랜치 후보를 사람이 확인해 `data/market/youtube-channels.json`에 넣으면 복구된다.
- 데이터 점검(2026-11-20 전수 점검에서 고친 것): ①멜론 차트에서 '진영 (GOT7)'처럼 **괄호 안에만 그룹명이 있는 표기는 멤버 솔로 곡**이라 `charts.ts`의 matchChartArtist가 걸러낸다(유닛 '소녀시대-효리수 …'는 앞에 그룹명이 있어 그대로 포함). ②이름이 일상어인 그룹은 `TITLE_ONLY_IDS`에 넣어 제목에 이름이 든 기사만 센다(hori7on: '뉴 호라이즌' 등으로 30일 290건이 잡혔으나 제목 일치 0건). ③(2026-12-09 Last.fm 제거로 무효) Last.fm이 엉뚱한 아티스트로 잡히는 그룹은 `LASTFM_NAME_OVERRIDES`로 검색 이름을 바꾼다(nowadays: 'NOWZ' → 우크라이나 밴드 'Noїz'가 잡혀 '나우즈'로). ④(2026-12-09 Last.fm 제거로 무효) Last.fm이 같은 그룹을 철자만 다른 두 페이지로 가진 경우(autocorrect=1이 기록 적은 쪽으로 보냄: BABYMONSTER 60만→3.8만, tripleS 46만→1.1만) `resolveLastfm`이 autocorrect 0·1을 모두 받아 K-pop 태그로 확인된 쪽과 같은 이름인 페이지 중 기록이 많은 쪽을 쓴다. 동명이인(테크노 'Lucy')은 태그로 계속 걸러진다. 고른 페이지 자체에 태그가 없을 수 있어 `korean: true`로 돌려준다 — 2026-11-21 이 처리가 없어서 BABYMONSTER·tripleS·STAYC·에이핑크·템페스트·FT아일랜드·씨엔블루가 아예 빈 값이 됐다. 하루 1번만 받으므로 값이 빈 그룹은 다음 실행에서 다시 받는다(안 그러면 다음 날까지 비어 있다).
- **남은 한계**: 멤버 솔로 기사가 그룹 기사로 집계된다(소녀시대 30일 749건 중 제목에 이름이 든 건 9.5%, 동방신기 4.7%). 음원은 솔로 곡을 빼는데 뉴스는 포함해 기준이 다르다. 바꾸려면 사용자 확인 필요.
- **기준을 다시 잡을 때(DATA_EPOCH 올림) 주의**: 새 기준의 첫 실행은 모든 출처가 다 있어야 기록을 만든다. 하나라도 실패하면 기록을 안 만들고 `state.coverageFrom`을 지운 뒤 다음 실행을 기다리는데, 이때 **뉴스가 25분 캐시면 깊게 다시 받지 않아** 복원용 기사가 없는 채로 기준점이 박히고 90일 복원이 통째로 건너뛰어진다(2026-11-22 멜론 연결 실패로 실제 발생, 일별 기록 1일만 남음). 그래서 `refreshNews`는 **기준점이 없고 기사 범위 기록도 비어 있으면 캐시를 무시**한다. 복원이 돌았는지는 run-report의 `backfill`과 history의 daily 길이로 확인한다. 그동안 `latest.json`이 없어 사이트는 데이터 없음 상태가 된다.
- **업계 관점 QA(2026-11-29)에서 고친 것**: ①**조정 신호가 제목만 본다**(예전엔 제목+설명문). 설명문까지 보니 'JYP 3분기 영업익 18% 증가' 같은 호재가 본문의 '입대' 때문에 부정으로 잡혔다. 키워드에서 '부상'(외조부상·"신예로 부상"까지 매칭 — 샤이니 민호 철인3종 기사 때문에 조정 114.6점으로 전체 1위였다)·'폭로'(소녀시대 전참시 숙소 폭로전)·'비판'(칼럼 인용)·'사생활'을 빼고, 빠져 있던 혐의·고발·폭행·마약·도박·횡령·실형을 넣었다. 제목에 무혐의·불기소·사실무근이 있으면 세지 않는다(`RISK_CLEARED`). 승소·해명·부인은 **넣지 않았다** — '민희진 승소'는 르세라핌 소속사에겐 패소라 누구 얘기인지 알 수 없다. ②**음원 차트 점수를 최근 24시간 평균**으로 쓴다(`chartPointsOf`, `state.chartRecent`에 시간당 스냅샷 보관). 멜론 TOP100 구성이 새벽에 바뀌며 한 시간 만에 음원이 TXT −20.7·BTS −16.8점씩 튀었고 모멘텀이 3배로 키워 **지수가 매일 밤 01~02시에 −1.5% 빠졌다가 아침에 회복**했다. ③써클 아카이브를 **주 1회 → 매일**(주 1회라 11-08주에서 멈춰 3주간 새 앨범이 0건이었다). ④아티스트 상세 가격 차트 아래 **'이 차트를 만든 것'** 해설 추가(`lib/market/chartStory.ts`: 기간 시작·끝 원점수를 비교해 가격을 가장 많이 움직인 변수 2개와 실제 근거를 문장으로).
- **QA에서 남겨 둔 것(사용자 판단 필요)**: 랭킹 기본 정렬이 '종합=가격'이라 팬덤이 작아도 앨범·기사 밀도가 높으면 위로 올라간다(리센느가 BTS·블랙핑크보다 위). 증시로 치면 시가총액이 아니라 주가로 줄 세우는 것 — 기본을 팬캡으로 바꿀지 정해야 한다. 조정 신호는 키워드 방식이라 **피해자인 기사도 그룹 악재로 센다**(라이즈 팬 폭행 사건, 잔나비 멤버 협박 사건). 홈 '주요 뉴스'가 가십·화보 기사 위주로 채워진다(빅뱅 항목에 탈퇴자 승리 기사가 올라온다).
- 진단은 `market-data` 브랜치의 `run-report.json`을 본다(Actions 로그는 이 환경에서 못 읽음). 기준을 다시 잡으려면 collect.ts의 `DATA_EPOCH`를 올린다.
- 사이트: `lib/market/dataset.ts`가 market-data를 읽고(2분 캐시), `engine.ts`/`queries.ts`가 가격·등락률·시리즈를 만든다. 계산식은 `lib/market/formula.ts` 하나뿐(수집기와 공유).
- **새 방정식 1단계(2026-11-21 사용자 요청, DATA_EPOCH 14)**: 변수 간 중복을 측정해 7개 → 6개로 줄였다. 측정값: 뉴스↔활동 +0.92, 뉴스↔브랜드 +0.90, 음원↔팬덤 +0.87, 누적 소비↔청취자/구독자 +0.98. ①조정은 부정 기사 **건수 → 비율**(`riskScore(risk30d, news30d)`, `riskRate`는 전체 평균 2%로 보정: 가상 기사 30건). 건수로는 기사 많은 팀이 자동 불리했다(리센느 부정 8.8%에 112.9점 vs 몬스타엑스 57.3%에 103.3점). ②누적 재생·조회를 **팬덤으로 이동**(`fandomScore`가 청취자·구독자·재생·조회 4개 평균), 음원은 멜론 차트 중심(`musicScore`: 차트 밖은 누적 소비의 OFF_CHART_SHARE=45%를 바닥으로, OFF_CHART_CAP=35점 상한). ③브랜드·활동은 변수에서 빼고(`variables.ts`의 enabled:false) 화제성 가중치로 흡수(`newsScore`의 NEWS_ACTIVITY_GAIN 0.15 + NEWS_BRAND_GAIN 0.10, 최대 1.25배). 원점수는 더보기 근거로 계속 계산·저장한다. ④**데이터 없는 변수(원점수 0)는 종합 점수 평균에서 제외**한다(`positiveWeight`). MIN_RAW=1은 기록이 있는데 작은 경우에만. ⑤보정 상수 `SCORE_CALIBRATION`=15로 중위 그룹을 50점(가격 100)에 맞췄다 — 변수나 계수를 바꾸면 **다시 측정해야 한다**. 결과: 점수 p5 34 / 중위 50 / p95 77.5, 가격 57~229, 최저점 묶임 0팀. 상위권 순위는 거의 그대로.
- **새 방정식 2단계(2026-11-22, DATA_EPOCH 15)**: 써클차트 초동판매량을 **음반** 변수로 추가(계수 1.0, 양수 계수 합 4.5 → 5.5, `SCORE_CALIBRATION` 15 → **17.6**). `albumScore(초동, 경과일)` = band(초동, 1,000장→15점, 100만장→88점) × e^(−경과일/ALBUM_DECAY_DAYS=180). 발매가 여러 번이면 **지금 점수가 가장 높은 발매**를 쓴다(가장 최근이 아니라 — 본 앨범 뒤 특별판이 몇백 장으로 재진입해 덮어버린다: 에스파 LEMONADE Nemo판 8,287장). 아카이브가 3년을 덮으므로 **'차트에 든 앨범 없음'은 모르는 게 아니라 측정된 사실**이라 최저 1점을 주고 평균에 넣는다(제외하면 3년간 앨범 없는 팀이 2년 전 앨범 있는 팀보다 유리해진다). 아카이브를 못 읽으면 0(제외)으로 떨어뜨린다. 수집: `circle-archive.yml`(매주 일요일 + `circle-archive-run` 브랜치 푸시)이 `scripts/market/circle-archive.ts`로 `circle-archive` 브랜치(circle-album-weekly.json.gz 원본, album-history.json.gz 그룹별 발매, report.json)에 쌓는다. 주차↔날짜는 예전엔 차트 화면의 날짜 드롭다운에서 읽었는데(PC·모바일용으로 두 번 들어 있어 중복 제거가 필요했다), **2026-11-29 써클이 화면을 바꾸면서 드롭다운이 사라졌다**(option 0개, API는 그대로 200). 지금은 규칙으로 만든다 — **한 주는 일요일에 시작하고, 그 주 토요일이 속한 해의 1주차부터 센다**(Y년 1주차 = Y-1년 12월 26일 이후 첫 일요일. 아카이브 160주 전부와 연말 경계 3곳에서 확인). 화면이 읽히면 그걸 쓰고, 못 읽으면 계산한다. 아직 안 나온 주(끝난 지 10일 미만)는 빈 주로 굳히지 않고 다음 실행에 맡긴다. 아카이브가 2주 넘게 멈추면 run-report의 circle이 `partial`이 되고 notes에 남는다. 결과: 160주(2023-10~), 165/188팀에 초동 기록, 점수 중위 49.9·가격 중위 100.
- 남은 단계(설계는 사용자 문서 `FANDEX 새 방정식` 아티팩트): 3단계 = Spotify(해외 팔로워, 무료 키 필요)·DART(소속사 매출·영업이익, 무료 키 필요. 기여도는 같은 소속사 그룹들의 팬덤 점수 비율로 기계적으로 나눈다)·네이버 데이터랩(검색량, 새 키가 아니라 기존 뉴스 앱에 '데이터랩' 권한 추가. 현재 401). 사용자 확인이 필요한 미정 사항: 멤버 솔로 기사를 그룹 기사로 셀지(음원은 솔로 곡을 빼는데 뉴스는 포함), 계수값.
- 원점수: 실제 숫자를 **두 기준점 로그 눈금**(`band`, SCORE_BAND의 [아래값→15점, 위값→88점], 위값을 넘으면 100점 초과)으로 환산한다. 2026-11-08 100점 상한 제거, 2026-11-12 0점 그룹 없애기(최소 1점 MIN_RAW), 2026-11-12 점수가 좁고 낮다는 요청으로 기준점을 실제 분포의 10~90% 지점에서 다시 잡았다. 음원 = 멜론 차트 점수 중심(차트 밖은 유튜브 누적 조회의 45%, 상한 35점) — 차트 밖 160팀도 소비로 퍼진다. 뉴스 = 하루 평균(7일 45%+30일 35%+90일 20%). 브랜드·활동·조정 = 30일 60% + 90일 40%(30일 환산). 모멘텀 폭 MOMENTUM_GAIN=3. 기사 보관은 91일(LONG_DAYS+1). 계수(2026-11-22): 음원 1.2, 음반 1.0, 화제성 1.0, 팬덤 1.3, 모멘텀 1.0, 조정 −1.0. 브랜드 0.9·활동 0.8은 enabled:false로 점수에서 빠짐(양수 계수 합 5.5).
- 가격 = 100·e^((점수−50)/50), 팬캡 = 가격×(유튜브 구독자/10만), KMI = Σ팬캡÷제수(과거 복원 첫날 마감 = 1,000, 팬덤 규모·종목 변경 시 제수 조정). 등락률은 전일·7일 전·30일 전 마감 대비.
- 기록이 기간만큼 없으면 등락률은 null('—'). 거짓 숫자를 채우지 않는다.
- **실데이터가 없는 변수는 화면에 내지 않는다** (`variables.ts`의 `enabled`).
- 유튜브: `youtube-resolve.yml`(매일)이 공식 채널 후보를 `youtube-resolve` 브랜치에 쌓는다. 사람이 확인한 채널만 `data/market/youtube-channels.json`에 넣고(173팀, 잘못 잡힌 15팀은 excluded), 수집기는 그 목록의 구독자 수를 하루 1번 받는다. SNS/팬덤 = 구독자 점수와 누적 조회 점수 평균(2026-12-09부터 Last.fm 제외).

## 디자인
- PC 우선, 다크 모드 지원(`data-theme="night"`). 레퍼런스: NH투자증권, 토스증권.
- 한국 증시 관례: 상승 빨강(`fx-up`), 하락 파랑(`fx-down`). 색은 `globals.css`의 `--fx-*` 토큰만 쓴다.
- 글꼴 Pretendard, 숫자는 `fx-num`(고정폭 숫자).

## 저장소 구성 (2026-12-02 정리)
예전 구조(승인 게이트·attestation·Vercel 블롭 수집·product/intelligence 레이어)를 전부 지웠다. **1,534개 → 84개 파일.**
남은 것만 쓴다:
- `app/` — 라우트 9개뿐: `/`(홈), `/ranking`, `/artists`, `/artists/[id]`, `/compare`, `/privacy`, `/terms`, `/youtube-analytics-evidence`, `/api/health`. 화면은 `app/components/market/*`.
- `lib/market/` — 계산·조회의 전부(formula·variables·queries·engine·dataset·explain·chartStory·charts·artists·time·types·dataFiles·musicHistory·albumHistoryFile). `lib/youtubeAudit.ts`는 Google 심사용 증거 페이지 전용.
- `scripts/market/` — collect.ts(수집기), music-archive.ts, circle-archive.ts, resolve-youtube.ts, build-universe.mts, charts.ts.
- `data/market/` — universe.json, youtube-channels.json. `app/data/v4/artistUniverse.ts`는 build-universe.mts의 원본이라 남겨 뒀다.
- `.github/workflows/` — **8개만 남겼다**: market-collect, naver-news-blob-only-recurring-production-v1(Render :17 크론), music-archive, circle-archive, youtube-resolve, deploy, preview-check, execute-sns-fandom-youtube-v2-render-trigger-v1.
- `execute-sns-fandom-youtube-v2-render-trigger-v1.yml`은 **Render :07 크론이 이름으로 부르고 있어서 파일만 남긴 빈 껍데기**다(내용은 안내 한 줄). 크론이 부르는 워크플로가 없으면 매번 실패로 쌓인다. Render 대시보드에서 7분 크론을 지운 뒤 이 파일도 지우면 된다.
- 테스트(354개)·docs(139개)·scripts/source-sandbox(150개)는 전부 지웠다. 지금 테스트는 없고, 검증은 preview-check의 lint·typecheck·build·스크린샷으로 한다.
- package.json 스크립트도 11개로 줄였다. **의존성은 손대지 않았다** — `npm ci`는 package-lock.json과 어긋나면 실패하는데 이 환경에서 npm을 돌릴 수 없어 lock을 다시 만들 수 없다. `pg`·`@types/pg`·`@vercel/blob`·`@vercel/functions`는 더 이상 쓰지 않으니, npm을 돌릴 수 있을 때 lock과 함께 지우면 된다.

## 작업 방식
- 바이브코딩: 작게 고치고, 화면으로 확인하고, main에 바로 커밋·푸시한다. 예전의 승인 게이트·attestation 머지 절차는 쓰지 않는다.
- 화면 변경은 `work/*` 브랜치에 먼저 올리면 preview-check가 lint·typecheck·build·스크린샷을 돌리고 결과를 `preview-shots` 브랜치에 남긴다. 통과하면 main으로 fast-forward.
- 배포: Vercel은 무료 한도 초과로 차단 상태. Render `fandex-product-self-host-v1`에 배포한다. 2026-11-12부터 `deploy.yml`이 main 푸시마다 lint·typecheck·build를 돌리고 통과하면 `RENDER_DEPLOY_HOOK_URL` 시크릿의 Deploy Hook으로 자동 배포한다(시크릿이 없으면 검사만 하고 건너뛴다). Render 대시보드의 Auto-Deploy는 꺼 둔 채로 둔다 — 켜면 검사 없이 두 번 배포된다.
- Render 크론 2개는 계속 쓴다: 17분 크론 = 실데이터 수집 트리거. 7분 크론은 예전 SNS 유튜브 측정 워크플로를 부른다(정리 대상). Render 크론이 부르는 워크플로 파일 이름과 입력값은 바꾸지 않는다.
