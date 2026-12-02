<div align="center">

<img src="docs/images/readme/hero.svg" width="100%" alt="NewCodes — 72개 기업, 기술 블로그 글 19,001개, 유튜브 영상 4,451개를 하이브리드 검색과 RAG 답변으로 제공">

**[서비스 newcodes.net](https://newcodes.net)** &nbsp;·&nbsp; **[개발 블로그](https://velog.io/@newcodes7/posts)**

![Java](https://img.shields.io/badge/Java-26-ED8B00?logo=openjdk&logoColor=white)
![Spring Boot](https://img.shields.io/badge/Spring%20Boot-4.1-6DB33F?logo=springboot&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector%20·%20ParadeDB-4169E1?logo=postgresql&logoColor=white)
![AWS Bedrock](https://img.shields.io/badge/AWS%20Bedrock-Claude-232F3E)
![k6](https://img.shields.io/badge/k6-AWS%20Fargate-7D64FF?logo=k6&logoColor=white)
![Grafana](https://img.shields.io/badge/Grafana-Prometheus%20·%20Loki%20·%20Tempo-F46800?logo=grafana&logoColor=white)

</div>

> 흩어진 기업 기술 블로그 글을 한 곳에 모아, 더 많은 개발자에게 전달합니다.
> 이 문서는 그중 **하이브리드 검색**과 **RAG 답변**을 어떻게 만들고, 어떻게 쟀고, 어떤 숫자로 결정했는지에 초점을 둡니다.

## 목차

1. [한눈에 보기](#1-한눈에-보기)
2. [시스템 아키텍처](#2-시스템-아키텍처)
3. [하이브리드 검색](#3-하이브리드-검색) — 파이프라인 · 벡터 2단계 · NSF · 정확도 평가 · 성능
4. [RAG 답변](#4-rag-답변) — 파이프라인 · 동시성 상한 90 · 과부하 셰딩 · 스트림당 메모리
5. [캐시 전략](#5-캐시-전략)
6. [안정성](#6-안정성)
7. [어떻게 측정했나](#7-어떻게-측정했나)
8. [기술 스택](#8-기술-스택)
9. [모듈 구조](#9-모듈-구조)
10. [개발 과정과 운영](#10-개발-과정과-운영)
11. [관련 링크](#11-관련-링크)

---

## 1. 한눈에 보기

| 항목 | 내용 |
|------|------|
| **유형** | 개인 웹 프로젝트 (기획·개발·운영 1인) |
| **기간** | 2025.05 \~ 진행 중 (약 19개월) |
| **규모** | 72개 기업 · 기술 블로그 글 19,001개 · 유튜브 영상 4,451개 · 임베딩 청크 약 15.5만 개 (2026-09 기준) |
| **핵심** | BM25 + Vector 하이브리드 검색, 근거를 인용하는 RAG 답변(SSE), 부하테스트로 정한 동시성 상한 |

**만든 이유** — 양질의 기업 기술 블로그 글이 충분한 관심을 받지 못하고 묻히는 문제를 해결하고자 했습니다.

- 최신 글뿐 아니라 시간이 지나도 가치 있는 **과거 글까지 다시 발견**할 수 있는 서비스
- 흩어진 기술 콘텐츠를 **한 곳에 모아** 더 많은 개발자에게 전달
- 블로그 글·유튜브 영상을 함께 모으고, **하이브리드 검색과 AI 답변(RAG)** 으로 원하는 내용을 바로 찾도록 확장

<img src="docs/images/readme/highlights.svg" width="100%" alt="핵심 성과: 검색 NDCG@10 0.851, 요청당 DB 블록 접근 −92%, 커넥션 점유 −55%, RAG 동시 스트림 상한 90, 3배 과부하에도 4.0 RPS 유지, 스트림당 힙 −48%">

> 모든 수치는 저장소에 남긴 측정 문서에서 가져왔습니다 — [`load-test/results/`](load-test/results/), [`search-eval/results/`](search-eval/results/), [`docs/`](docs/)

---

## 2. 시스템 아키텍처

<img src="docs/images/readme/architecture.svg" width="100%" alt="시스템 아키텍처: 브라우저 → Nginx → Blue/Green Spring Boot(유입 제어 → 검색/RAG) → PostgreSQL(ParadeDB BM25, pgvector), 외부 API로 Clova 임베딩과 AWS Bedrock">

- **검색 엔진을 따로 두지 않았습니다.** PostgreSQL 하나에서 BM25(ParadeDB `pg_search`)와 벡터(pgvector)를 함께 돌려, 색인 동기화와 운영 대상을 줄였습니다.
- **작은 자원이 모든 결정의 전제입니다.** 힙 512MB, HikariCP 풀 5, DB 2코어 — 그래서 "커넥션을 얼마나 오래 쥐는가"와 "동시에 몇 개를 받을 것인가"를 숫자로 정해야 했습니다.
- 배포는 GitHub Actions → GHCR → `deploy.sh`의 Blue/Green 전환. Nginx `set $backend` 변수로 무중단 전환하고, 헬스체크(`/actuator/health`) 통과 후에만 트래픽을 넘깁니다.

---

## 3. 하이브리드 검색

`kafka` 같은 한 단어도, `React 상태관리 라이브러리 비교` 같은 자연어도 잘 찾도록 **키워드 일치(BM25)** 와 **의미 유사도(Vector)** 를 함께 씁니다.

### 3-1. 파이프라인

<img src="docs/images/readme/search-pipeline.svg" width="100%" alt="하이브리드 검색 파이프라인: 유입 제어와 single-flight를 거쳐 Vector 경로와 BM25 경로를 병렬 실행한 뒤 cross-scoring과 NSF로 융합">

- **벡터 경로를 가장 먼저 띄웁니다.** 벡터의 지배 항목은 Clova 임베딩 HTTP 호출(실측 246\~658ms)이고, 이 구간은 DB 커넥션을 쥐지 않습니다. 그 대기 뒤에 유의어 확장 DB 쿼리(150\~165ms)를 겹쳐, 자원 경합 없이 wall time만 줄였습니다.
- **single-flight** — 같은 키워드의 동시 요청은 첫 진입자만 계산하고 나머지는 in-flight future에 합류합니다(대기 상한 30초). 리더는 `finally`에서 future를 반드시 종료시킵니다. 미완료 future가 캐시에 남으면 그 키워드의 모든 후속 요청이 멈추기 때문입니다.
- **한쪽에만 잡힌 글은 반대쪽 점수를 채워 넣습니다(cross-scoring).** 이때 벡터 Stage 1에서 이미 계산한 후보 점수를 재활용해 DB 왕복을 줄입니다. 재활용은 "후보 점수 ≤ 전체 청크 점수"가 성립하는 경우(후보 청크가 top-K개 이상)에만 합니다.
- 한국어는 Lucene Nori, 영어는 Lucene 영어 분석기로 형태소 분석하고, 기술 용어 약 1,700개와 유의어 사전으로 검색어를 확장합니다. 따옴표 검색(`"kafka"`)은 제목 정확 매칭 후 벡터 유사도로 정렬합니다.

### 3-2. 벡터 검색 — 2단계 퍼널

<img src="docs/images/readme/vector-funnel.svg" width="100%" alt="벡터 2단계 퍼널: 154,992 청크 → binary HNSW로 후보 200청크 → halfvec 코사인 재계산 → 임계값 0.52 이상">

- **Stage 1**: `bit(1024)` binary 양자화 벡터로 HNSW 해밍 거리 탐색 → 후보 200청크 (`hnsw.ef_search=250`)
- **Stage 2**: 후보만 `halfvec(1024)`(FP16)으로 코사인 재계산. 벡터를 L2 정규화해 두어 내적이 곧 코사인입니다.
- 아티클 점수는 그 글에서 가장 비슷한 **청크 상위 3개의 평균**입니다. 임계값은 일반 검색 0.52, RAG 근거 검색 0.6.
- binary 벡터는 청크 행에 인라인으로, halfvec은 별도 테이블에 둡니다. Stage 2가 halfvec을 TOAST에서 꺼내는 비용이 크기 때문에 "정밀 계산은 후보에만"이 성능의 핵심입니다.

### 3-3. NSF 점수 융합과 적응형 가중치

<img src="docs/images/readme/nsf-weights.svg" width="100%" alt="NSF: 정규화 점수의 가중합을 가중치 합으로 나눈다. 검색어가 1단어면 BM25 0.6, 2단어면 0.5, 3단어 이상이면 0.4로 가중치가 이동">

- 순위만 쓰는 RRF 대신 **점수 크기를 보존하는 NSF(Normalized Score Fusion)** 를 씁니다. 유사도가 압도적으로 높은 결과가 순위 1·2위 차이로 뭉개지지 않습니다.
- 가중치는 검색어 단어 수(1 / 2 / 3+)에 따라 바뀌고, `search_weight_config` 테이블에 있어 **관리자 화면에서 재배포 없이** 조정합니다. 아래 정확도 평가의 "1단어는 BM25가 가장 강하다"는 결과가 이 설계를 뒷받침합니다.

### 3-4. 정확도 평가 — 하이브리드가 정말 나은가

<img src="docs/images/readme/search-accuracy.svg" width="100%" alt="검색 정확도: NDCG@10 하이브리드 0.851, 벡터 단독 0.792, BM25 단독 0.705. 1단어 검색은 BM25가 가장 높고 질문이 길수록 하이브리드가 앞선다">

"검색이 좋아졌다"를 감이 아니라 숫자로 말하기 위해 평가 파이프라인([`search-eval/`](search-eval/))을 만들었습니다.

| 단계 | 내용 |
|------|------|
| 쿼리 | 50개 = 5유형 × 10 (1단어 · 2단어 · 3단어+ · 구체적 질문 · 기업 지목) |
| 판정 풀 | 운영 API 1회 호출로 하이브리드·BM25·벡터 top-10을 함께 수집 → 합집합 950쌍 (TREC pooling) |
| 판정 | Claude Sonnet 4.6, 0–3점 척도(UMBRELA 변형), 근거 인용 강제. 입력 형식(쿼리 중심 발췌)도 A/B로 골랐다 |
| 신뢰도 | 20% 재판정 일치 κ **0.95** · 사람 앵커 60쌍 κ **0.31**(GPT-4o 대 사람 문헌값 0.31 수준) · 사전 등록한 편향 게이트 통과 |
| 통계 | paired bootstrap 95% 신뢰구간 (B = 10,000) |

- 하이브리드는 BM25 단독 대비 **NDCG@10 +0.147** (95% CI +0.090 \~ +0.206), 벡터 단독 대비 **+0.059** (+0.030 \~ +0.089) — 두 구간 모두 0을 포함하지 않습니다.
- **가중치 스윕**(BM25 비중 0 → 1, 0.05 간격)에서 1단어 쿼리는 BM25 0.65가 최고였지만 신뢰구간이 [−0.005, +0.076]으로 0을 포함해 **운영 가중치를 바꾸지 않았습니다.** 유의하지 않은 개선은 반영하지 않는다는 원칙입니다.
- 평가 중에 **중복 청크 1,184행**(아티클 100개)을 발견해 `V1_39` 마이그레이션으로 제거하고 유니크 인덱스를 걸었습니다.

<details>
<summary>표로 보기 — 전체 지표 / 쿼리 유형별 NDCG@10</summary>

| 시스템 | NDCG@10 | P@5 | Recall@10 (판정 풀 기준) | MRR |
|---|---|---|---|---|
| **하이브리드** | **0.8513** | **0.7600** | **0.6703** | **0.8817** |
| 벡터 단독 | 0.7924 | 0.7000 | 0.6352 | 0.8274 |
| BM25 단독 | 0.7046 | 0.6440 | 0.4868 | 0.8257 |

| 쿼리 유형 (각 n=10) | 하이브리드 | BM25 단독 | 벡터 단독 |
|---|---|---|---|
| 1단어 | 0.9200 | **0.9267** | 0.8155 |
| 2단어 | **0.9128** | 0.7739 | 0.8797 |
| 3단어+ | **0.9223** | 0.6746 | 0.8618 |
| 구체적 질문 | **0.8217** | 0.5999 | 0.7864 |
| 기업 지목 | **0.6796** | 0.5481 | 0.6184 |

유형별 값은 n=10이라 방향만 참고합니다. 출처: [`search-eval/results/2026-08-22-baseline.md`](search-eval/results/2026-08-22-baseline.md), [`2026-08-22-sweep.md`](search-eval/results/2026-08-22-sweep.md)
</details>

### 3-5. 성능 — 트레이스로 찾고, A/B로 고치고, 사다리로 상한을 정했다

**① 어디가 느린가** — 운영 트레이스 한 건을 구간별로 뜯어봤습니다.

<img src="docs/images/readme/search-trace.svg" width="100%" alt="검색 1건 트레이스 856ms: 유의어 확장 164ms, 벡터 351ms(Clova 246ms), 벡터 보충 105ms, BM25 보충 171ms가 크리티컬 패스">

**② 하나씩 고치고, 하나씩 쟀다** — 변경마다 같은 부하 레벨에서 전/후를 비교했습니다.

<img src="docs/images/readme/search-optimizations.svg" width="100%" alt="검색 최적화 A/B: 에러율 −94%, 벡터 보충 쿼리 17배, 요청당 버퍼 블록 −92%, DB CPU −76%, 커넥션 점유 −55%, p95 −83%, article 인덱스 스캔 −96%">

- 원칙은 **커넥션 풀 총 점유량 = 체크아웃 횟수 × 한 번 머무는 시간** 입니다. 임베딩 HTTP 호출에서 `@Transactional`을 걷어내고, `/api/**`의 OSIV를 끄고, NSF 계산과 로그 기록을 트랜잭션 밖으로 뺐습니다.
- 작은 DB에서는 병렬 쿼리가 오히려 독이었습니다 — `max_parallel_workers_per_gather` 2 → 0으로 캐시 미스 처리량 1.33 → 약 2.46 RPS.
- **쿼리 벡터 파라미터가 행마다 다시 파싱되고 있었습니다.** pgjdbc가 5회 실행 후 generic plan으로 바뀌면, 11.8KB짜리 벡터 텍스트를 halfvec으로 파싱하는 비용(행당 97µs — 실제 거리 연산 2.5µs의 38배)이 행마다 반복됩니다. `MATERIALIZED` CTE로 한 번만 파싱하게 바꿔 벡터 보충 쿼리를 91ms → 5ms로 줄였습니다.

**③ 몇 개까지 받을 것인가** — VU를 계단처럼 올려 처리량이 꺾이는 지점을 찾았습니다.

<img src="docs/images/readme/search-ladder.svg" width="100%" alt="검색 부하 사다리: VU5 12.85, VU10 14.33(정점), VU15 10.19, VU20 5.17 RPS. 동시성 상한은 15">

<details>
<summary>표로 보기 — 최적화 A/B · 부하 사다리</summary>

| 변경 | 지표 | 전 | 후 | 변화 |
|---|---|---|---|---|
| 임베딩 호출에서 `@Transactional` 제거 (캐시 히트 모드) | VU100 RPS / 에러율 | 16.3 / 31.6% | 84.2 / 1.8% | +416% / −94% |
| 쿼리 벡터 파라미터 행별 재파싱 제거 | 벡터 보충 쿼리 (SQL 단독) | 91.18ms | 5.25ms | 17.4× |
| 워밍 쿼리 제거 · 유의어 확장 병렬화 · UNION ALL | 요청당 버퍼 블록 | 226,152 | 17,621 | −92% |
| 〃 | 요청당 DB CPU | 0.731s | 0.178s | −76% |
| 〃 | VU5 RPS | 2.29 | 5.93 | +159% |
| `/api/**` OSIV off | 요청당 커넥션 점유 | 430ms | 195ms | −55% |
| 〃 | VU5 p95 / RPS | 3,312ms / 5.30 | 559ms / 11.35 | −83% / +114% |
| 중복 `article` 조인 제거 | 요청당 article 인덱스 스캔 | 1,113 | 49 | −96% |
| 〃 | VU10 p95 / RPS | 2,042ms / 8.08 | 920ms / 13.86 | −55% / +72% |

| VU | RPS | p50 | p95 | 5xx | DB CPU |
|---|---|---|---|---|---|
| 5 | 12.85 | 356ms | 499ms | 0 | 79% |
| **10** | **14.33** | 589ms | 959ms | 5 | 78% |
| 15 | 10.19 | 908ms | 1,536ms | 1 | 84% |
| 20 | 5.17 | 1,338ms | 18,882ms | 48 | — |

각 A/B는 서로 다른 날의 런이라 RPS를 단순 누적 비교하지 않습니다. 출처: [`load-test/results/`](load-test/results/) 2026-08-06 \~ 08-17 문서, [`docs/search/SEARCH_TRACE_ANALYSIS.md`](docs/search/SEARCH_TRACE_ANALYSIS.md)
</details>

---

## 4. RAG 답변

검색 페이지의 **"AI 기업 사례 모아보기"** — 질문하면 근거 글을 찾아 번호로 인용하며 답변을 SSE로 스트리밍합니다.

### 4-1. 파이프라인

<img src="docs/images/readme/rag-pipeline.svg" width="100%" alt="RAG 파이프라인: 유입 제어 → 시간당 한도 → 답변 캐시 → Haiku 전처리 → 하이브리드 근거 검색 → Sonnet 답변 스트리밍. 서버가 실제로 일하는 건 검색 0.3~0.6초뿐">

- **전처리 모델과 답변 모델을 분리했습니다.** 경량 모델(Claude Haiku 4.5)이 질문을 `{기업, BM25 키워드, 벡터 검색용 문장}` JSON으로 분해하고, 답변은 Claude Sonnet 4.5가 합니다. 첫 토큰 지연(TTFT)을 줄이고, temperature 0의 결정적 추출이라 전처리 결과를 6시간 캐시합니다.
- **지목한 기업을 못 찾으면 답하지 않습니다.** "토스의 장애 대응 사례"에서 `토스`가 기업 이름/별칭과 매칭되지 않으면 엉뚱한 회사 글로 답하는 대신 `notfound`를 보냅니다.
- 근거 검색은 검색 API와 같은 하이브리드 코어를 재사용하되 임계값을 0.6으로 올리고, **상위 5개 글 × 글당 3청크**만 근거로 넣습니다.
- **멀티 LLM 라우팅** — `RagLlmClientResolver`가 모델 ID로 Bedrock / Gemini / OpenAI 호환 구현체를 고릅니다. 관리자 RAG 테스트 화면에서 Claude·Nova·GPT·Gemini·Llama·Mistral·DeepSeek 등 16개 모델을 골라 같은 질문으로 시험합니다.
- **멀티턴** — 직전 대화를 전처리에 넣어 "그 회사는 다른 사례 없어?" 같은 지시어를 해석합니다. 멀티턴 질문은 캐시하지 않습니다.

### 4-2. 동시성 상한 90 — 꼬리 지연으로 정했다

<img src="docs/images/readme/rag-capacity.svg" width="100%" alt="RAG 동시성 상한 90의 근거: 첫 토큰 p99 배수가 VU90 1.09, VU105 1.27, VU120 1.29로 120% 기준선을 VU90과 105 사이에서 넘는다. p95는 평평해 VU120까지 통과로 잘못 읽힌다">

- 기준: **첫 토큰 p99가 무부하(VU45) 대비 120%를 넘지 않는 최고 레벨.** 90은 세 번의 런에서 1.01 · 0.97 · 1.09로 재현됐고, 처리량은 2.00 → 4.03 RPS가 됐습니다.
- **p95로 보면 안 됩니다.** 같은 구간에서 p95는 1.00 → 1.07로 평평해 VU120까지 통과로 읽힙니다. 동시성의 대가는 중앙값이 아니라 꼬리에 드러납니다.
- **이전 상한 45는 순환 논증이었습니다.** 45를 정한 사다리는 리미터 없이 돌았고, 동시성을 막던 건 AWS SDK 기본 커넥션 풀 50이었습니다(스트림 21.4초·풀 50에서 VU70이면 예상 대기 8.6초 ≈ 실측 8.1초). 우리가 정한 값이 아니라 SDK 기본값의 그림자였습니다.
- 불변식: **`bedrock.async-max-concurrency`(120) > 상한(90)**. 이게 뒤집히면 초과분이 429가 아니라 풀 앞의 조용한 대기가 됩니다.

<details>
<summary>표로 보기 — RAG 사다리 (런 5, 2026-09-05)</summary>

| VU | RPS | 첫 토큰 p95 (배수) | 첫 토큰 p99 (배수) | TTFB p99 배수 | DB CPU (2코어 중) |
|---|---|---|---|---|---|
| 45 | 2.00 | 8,424ms (1.00) | 10,583ms (1.00) | 1.00 | 0.56 |
| **90** | **4.03** | 8,615ms (1.02) | **11,565ms (1.09)** | 1.02 | 1.02 |
| 105 | 4.72 | 8,630ms (1.02) | 13,490ms (1.27) | 1.03 | 1.16 |
| 120 | 5.34 | 9,050ms (1.07) | 13,685ms (1.29) | 1.19 | 1.27 |

mock LLM 기준이며 레벨 전환 순간의 버스트가 p99 무릎에 일부 섞여 있습니다. 출처: [`load-test/results/2026-08-29-rag-virtual-thread-ab.md`](load-test/results/2026-08-29-rag-virtual-thread-ab.md) 13\~15장
</details>

### 4-3. 과부하 셰딩 — 받을 수 있는 만큼만 받는다

<img src="docs/images/readme/rag-shedding.svg" width="100%" alt="과부하 셰딩: VU 90, 135, 270에서 처리량 4.00, 4.02, 4.04 RPS로 평평, 동시 실행은 90에서 멈춤, 재기동 0회. 리미터가 없던 런은 VU140에서 완료 0건, 502 38,543건, OOM 재기동 3회">

- **레이트 리밋이 아니라 동시성 제한입니다.** 캐시 히트처럼 싼 요청은 permit을 금방 놓아 자연히 통과하고, 느린 요청일수록 오래 물려 자동으로 조여집니다.
- **거절은 예외를 던지지 않습니다.** SSE는 `SseEmitter`를 만들기 전에 상태코드를 확정해야 해서, `RagBusyResponse`가 응답에 429를 직접 쓰고 핸들러는 `null`을 반환합니다.
- **거절은 로그를 남기지 않습니다.** 리미터가 없던 붕괴 12분 동안 에러 로그가 37,338줄(초당 52줄) 쌓였습니다. 과부하 상황에서는 로깅 자체가 부하라서, 관측은 메트릭(`rag_concurrency_requests_total{result}`, `rag_concurrency_in_use`)에 맡깁니다.
- ⚠️ **동시성 상한은 DB를 지켜주지 않습니다.** DB CPU는 동시성이 아니라 RPS에 비례합니다. mock의 토큰 페이싱을 없애 요청을 1초로 줄이자, 리미터가 한 번도 걸리지 않은 채 동시 23에서 처리량이 10.34 → 0.60 RPS로 무너졌습니다. LLM이 빨라지면 같은 90이 DB를 넘길 수 있다는 걸 알고 쓰는 값입니다.

<details>
<summary>표로 보기 — 셰딩 검증 (런 6, 2026-09-05)</summary>

| VU | 완료 | RPS | 429 거절 | 동시 실행 최대 | LLM 스트림 최대 | p99 배수 |
|---|---|---|---|---|---|---|
| 90 | 1,712 | 4.00 | 2 | 90 | 90 | 1.00 |
| 135 | 1,722 | 4.02 | 3,522 | 90 | 89 | 0.77 |
| 270 | 1,725 | 4.04 | 14,192 | 90 | 89 | 0.80 |

k6는 429를 받으면 5초 뒤 재시도합니다(실사용자는 그러지 않으므로 거절 건수는 참고값). 출처: [`load-test/results/2026-08-29-rag-virtual-thread-ab.md`](load-test/results/2026-08-29-rag-virtual-thread-ab.md) 15장, [`2026-08-27-rag-ladder.md`](load-test/results/2026-08-27-rag-ladder.md) 5장
</details>

### 4-4. 스트림당 메모리 — 6바이트 청크에 2MiB 버퍼

<img src="docs/images/readme/rag-memory.svg" width="100%" alt="AWS SDK 이벤트스트림 디코더 버퍼를 2MiB에서 32KiB로 바꿔 스트림당 힙 3.60MB에서 1.87MB, live set 342에서 250MB, committed 힙 498에서 310MB, 스왑 아웃 제거">

- JFR로 힙을 떠 보니 45개 스트림에 `byte[2,097,152]`가 41개 — AWS SDK `MessageDecoder`가 스트림마다 초기 용량 2MiB 버퍼를 잡고 있었습니다. 설정 훅이 없어 같은 패키지 클래스로 **클래스패스 섀도잉**해 32KiB로 바꿨고, 업스트림 변경은 주간 워크플로([`eventstream-upstream-watch.yml`](.github/workflows/eventstream-upstream-watch.yml))가 감시해 이슈로 알립니다.
- **가상 스레드 A/B에서 배운 것** — 기존 `ThreadPoolExecutor(3, 6, 큐 50, CallerRuns)`를 가상 스레드로 바꾸자 처리량이 0.11 → 2.01 RPS(18배)가 됐지만, *플랫폼 스레드 + 캐시드 풀*도 똑같이 2.01이었습니다. 18배의 원인은 스레드 종류가 아니라 **풀 크기와 거절 정책**이었습니다. 가상 스레드의 실제 이득은 스트림당 스레드 수(0.01 vs 1.38)와 호스트 메모리(0.76 vs 1.98MB), 동시 165에서 retrieval −21%였습니다.

---

## 5. 캐시 전략

<img src="docs/images/readme/cache-map.svg" width="100%" alt="캐시 지도: RAG는 답변 1시간, 전처리 6시간, 근거 글 10분, 청크 5분 캐시. 검색은 single-flight 5분, 유의어 확장 30분, 벡터 결과 5분. 쿼리 임베딩은 두 경로 모두 DB에 영구 캐시">

| 레이어 | 기술 | 역할 |
|--------|------|------|
| 브라우저 | HTTP Cache-Control | 클라이언트 측 캐싱 |
| CDN | CloudFront → S3 | 썸네일·로고 이미지 서빙, 서버 전송 비용 절감 |
| Nginx | Stale-While-Revalidate | 페이지 TTFB **322ms → 15ms**, 백엔드 장애 시 캐시본 응답 |
| 애플리케이션 | Caffeine 15종 (TTL·가중치 기반) | 위 그림의 검색·RAG 단계 캐시, 블로그 페이지 |
| DB | `search_query_embedding` (halfvec 1024) | 쿼리 임베딩 영구 캐시 → Clova 호출 생략 |

- 크롤러가 새 글을 찾으면 로컬 캐시를 무효화하고, 유의어를 바꾸면 `searchTermExpansion`을 비웁니다.
- 답변 캐시는 **첫 턴 질문에만** 씁니다. 대화 이력이 붙은 질문은 매번 다르고, 잘못 재사용될 위험이 있기 때문입니다.

---

## 6. 안정성

### 유입 제어 (Admission Control)

동시에 처리할 수 있는 만큼만 받고, 넘치는 요청은 대기시키지 않고 **429로 즉시 거절**합니다. 검색과 RAG가 `ConcurrencyLimiter` 본체를 공유합니다.

| 경로 | 상한 | 근거 |
|------|------|------|
| 검색 `/api/search/articles` | 동시 15 | 처리량이 VU10에서 정점, VU15부터 꺾인다 ([3-5](#3-5-성능--트레이스로-찾고-ab로-고치고-사다리로-상한을-정했다)) |
| RAG `/api/rag/answer` | 동시 90 | 첫 토큰 p99 ≤ 무부하 대비 120%인 최고 레벨 ([4-2](#4-2-동시성-상한-90--꼬리-지연으로-정했다)) |

한도는 `search_concurrency_config` 테이블에 있어 재배포 없이 바꾸고, DB 로드에 실패해도 기본값으로 동작합니다.

### 임베딩 서킷 브레이커

Clova 장애 시 호출 자체를 건너뛰고, 벡터 빈 결과 → **BM25 단독 검색**으로 자연스럽게 폴백합니다.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> CLOSED
    CLOSED --> OPEN: 실패율 50% 또는 느린 호출(2초+) 80% 이상
    OPEN --> HALF_OPEN: 30초 대기
    HALF_OPEN --> CLOSED: 시험 호출 3회 통과
    HALF_OPEN --> OPEN: 시험 호출 실패
```

- 최근 20회 호출(최소 10회)을 슬라이딩 윈도로 봅니다. 임계값·대기 시간은 `embedding_circuit_config` 테이블에서 바꿉니다.
- **4xx(키 만료·잘못된 요청)는 실패로 세지 않습니다.** 우리 쪽 문제로 차단기가 열리지 않게 `ignoreException`으로 뺐습니다. resilience4j는 `recordException`이 false면 그 예외를 *성공*으로 세기 때문에 반드시 ignore 쪽이어야 합니다.
- Clova 장애는 에러보다 **느려짐**으로 먼저 오는 경우가 많아 느린 호출 비율도 봅니다.
- 애노테이션이 아니라 메서드 본문에서 감쌌습니다. 오버로드 간 self-invocation 구조라 프록시 AOP는 어느 쪽에 달아도 한 경로가 뚫립니다.
- 로그는 상태 전이에만, 관리자 화면에서 설정 변경·수동 리셋이 가능합니다.

### Nginx

- 경로별 Rate Limit 분리 — 일반 10r/s, API 120r/m, 자동완성 10r/s, AI 요약 5r/m, RAG 답변 10r/m (시간당 IP 30회는 앱에서 카운트)
- **백엔드가 죽어도 페이지는 응답합니다.** `proxy_cache_use_stale`로 캐시본을 내주고, 캐시에도 없으면 502 대신 `503 + Retry-After: 120`을 돌려 검색 엔진 크롤러에게 "잠시 후 다시 오라"고 알립니다. 운영 부하테스트 중 12분간 502가 10,948건 난 뒤 색인 수가 줄었던 경험에서 나온 조치입니다.

---

## 7. 어떻게 측정했나

| 무엇을 | 어떻게 |
|--------|--------|
| **부하** | k6 + xk6-sse를 **AWS Fargate** 태스크로 실행 (`X-LoadTest-Token`으로 rate limit 예외). 캐시 미스 모드는 요청마다 고유 키워드를 써서 캐시가 결과를 꾸미지 못하게 했다 |
| **외부 API 대역** | Bedrock Converse Stream·Clova 임베딩을 흉내 내는 **mock 서버**를 별도 ECS 서비스로 두고, 테스트할 때만 기동 |
| **서버 관측** | k6 결과는 Prometheus remote-write → Grafana. 서버 쪽은 Loki 단계 로그, Tempo 트레이스, postgres_exporter, node_exporter |
| **정확도** | [`search-eval/`](search-eval/) — 수집 → 판정 풀 → LLM 판정 → 점수 → 가중치 스윕 (각 단계 pytest 포함) |

측정에서 지킨 원칙:

- **손잡이는 한 번에 하나.** RAG 상한을 정한 런은 풀·리미터를 고정하고 VU만 바꿨습니다.
- **같은 레벨끼리, 정상상태 창으로** 비교하고, 결론은 **재현 3회**로 확인했습니다.
- **틀린 측정은 지우지 않고 철회 기록을 남깁니다.** 예: mock 임베딩이 안 떠서 벡터 검색이 꺼진 채 돈 런의 "24.6 RPS"는 BM25 단독 수치로 무효 처리했고, 측정한 적 없는 "RPS 10"은 인용하지 않습니다.

---

## 8. 기술 스택

| 분류 | 기술 |
|------|------|
| **Backend** | Java 26, Spring Boot 4.1, Virtual Threads, Spring Security 7 + OAuth2, JPA (Hibernate 7), Jackson 3 |
| **Database** | PostgreSQL, pgvector (binary HNSW + halfvec), ParadeDB `pg_search` (BM25), Flyway |
| **AI / LLM** | AWS Bedrock (Claude Sonnet 4.5 답변 · Haiku 4.5 전처리 외), Google Gemini, OpenAI 호환 API, Naver Clova Embedding v2 (1024차원) |
| **Search / NLP** | Lucene Nori 9.12 (한국어), Lucene 9.12 (영어), 기술 용어·유의어 사전 |
| **Crawling** | Selenium 4, WebDriverManager, Readability4j, Jsoup, Rome (RSS) |
| **External API** | DeepL (번역), YouTube Data, Google Analytics, Hacker News, StackExchange |
| **안정성** | 세마포어 유입 제어(429), resilience4j 서킷 브레이커, Nginx Rate Limit |
| **Infra** | AWS S3, CloudFront, Docker, Nginx, GitHub Actions → GHCR, Blue/Green |
| **Monitoring** | Prometheus, Grafana, Loki, Promtail, Tempo, Micrometer, OpenTelemetry |
| **Test / 측정** | JUnit 5 (PostgreSQL 통합 테스트), k6 + AWS Fargate, Python 평가 파이프라인 |
| **코드 품질** | Spotless (ratchet), SpotBugs + find-sec-bugs (SAST), Jacoco |

---

## 9. 모듈 구조

<details>
<summary>패키지 구조 펼치기</summary>

```
src/main/java/com/newcodes7/small_town/
├── search/       # 하이브리드 검색, RAG 답변, 자동완성, 검색 로그, 가중치·동시성 설정
│   ├── llm/      # RagLlmClient (Bedrock / Gemini / OpenAI) + RagLlmClientResolver
│   ├── scorer/   # HybridSearchScorer (NSF: min-max 정규화 + 가중합)
│   ├── scheduler/# 검색 사전 워밍, BM25 세그먼트 메트릭
│   └── service/  # ArticleSearchService, VectorSearchService, RagAnswerService,
│                 #   RagQueryPreprocessService, Rag/SearchConcurrencyLimiter 등
├── embedding/    # Clova 임베딩 (ArticleChunk / ChunkContent / ChunkVector), 서킷 브레이커
├── article/      # 아티클 CRUD, 용어 추출, 임베딩 트리거
├── crawler/      # 크롤링 + 외부 서비스 연동 (S3, GA, YouTube, DeepL, OpenAI, robots.txt)
├── hackernews/   # Hacker News 스토리·댓글 크롤링 및 번역
├── video/        # YouTube 비디오 큐레이션
├── theme/        # AI 기반 테마 분류
├── term/         # 기술 용어 관리 (동의어, StackExchange)
├── admin/        # 관리자 (카테고리, 임베딩 배치, 번역, GA, 검색 가중치, RAG 이력·모델 비교, 부하테스트)
├── corporation/  # 기업 관리, 파일 업로드 (S3/CloudFront)
├── auth/         # OAuth2 (Google, GitHub) + JWT
├── feedback/ · like/ · view/ · activity/ · notification/ · loadtest/
├── exception/    # 전역 예외 처리
└── global/       # 공통 엔티티, 설정, 형태소 분석기, 캐시, AOP, 유입 제어(ConcurrencyLimiter)
```

```
Corporation ─< Article ─< ArticleTerm ─ Term ─< TermSynonym
                      ├── ArticleTag ─ Tag
                      └── ArticleAnalyzedContent      # BM25 대상 (형태소 분석 결과)

ArticleChunk ─ Article
    ├── ChunkContent                                  # 텍스트 분리
    ├── embedding_binary  bit(1024)                   # 청크 행에 인라인 → HNSW
    └── ChunkVector.embedding_normalized halfvec(1024)  # Stage 2 재계산

SearchQueryEmbedding · SearchWeightConfig · SearchConcurrencyConfig · EmbeddingCircuitConfig
RagQueryLog · HackerNewsItem ─< HackerNewsComment · Like / ViewLog / ArticleClickLog
```
</details>

---

## 10. 개발 과정과 운영

- **약 19개월** 동안 GitHub Codespaces로 로컬 환경에 의존하지 않고 개발했습니다.
- **112개의 개발일지**로 사고의 흐름을 정리하고, **17개의 사용자 피드백**을 구현·개선에 반영했습니다.
- 성능·용량 결정은 [`load-test/results/`](load-test/results/)에, 설계·장애 분석은 [`docs/`](docs/)에 문서로 남겼습니다. 이 README의 모든 수치는 그 문서에서 왔습니다.
- 커밋 전 **Spotless(포맷) + SpotBugs·find-sec-bugs(SAST)** 게이트를 두되, 변경된 파일·라인만 검사해 레거시에 막히지 않도록 구성했습니다.

<details>
<summary>스케줄 작업 · 배포 명령</summary>

| 작업 | Cron | 설명 |
|------|------|------|
| Hacker News 크롤링 | `0 30 3 * * ?` | 매일 03:30, 인기 스토리·댓글 수집 및 번역 |
| 블로그 크롤링 | `0 0 4 * * ?` | 매일 04:00, 72개 기업 신규 글 수집 (robots.txt 준수, 기업마다 WebDriver를 띄우고 `finally`에서 종료) |
| YouTube 크롤링 | `0 30 4 * * ?` | 매일 04:30 |
| 본문 백필 크롤링 | `0 0 5 * * ?` | 매일 05:00, 본문이 짧게 수집된 글 재수집 |
| 검색 사전 워밍 | 5분 주기 + 매시 `:30` | 인기 검색어 캐시·인덱스 예열 |
| BM25 세그먼트 메트릭 | 5분 주기 | 인덱스 세그먼트 상태 관측 |

```bash
./deploy.sh deploy    # 새 버전 배포 (자동 Blue-Green 전환)
./deploy.sh rollback  # 롤백
./deploy.sh status    # 상태 확인
```
</details>

---

## 11. 관련 링크

**서비스 & 코드**
- 서비스: https://newcodes.net
- GitHub: https://github.com/NewCodes7/newcodes
- 공식 블로그: https://velog.io/@newcodes7/posts

**기술 포스팅**
- [CDN 도입했는데 4밖에 향상이 안 된다고?](https://velog.io/@newcodes7/CDN-%EB%8F%84%EC%9E%85%ED%96%88%EB%8A%94%EB%8D%B0-4%EB%B0%96%EC%97%90-%ED%96%A5%EC%83%81%EC%9D%B4-%EC%95%88-%EB%90%9C%EB%8B%A4%EA%B3%A0)
- [NginX로 TTFB 95% 개선](https://velog.io/@newcodes7/NginX%EB%A1%9C-TTFB-95-%EA%B0%9C%EC%84%A0)
- [오잉 왜 캐시가 안 사라지지?](https://velog.io/@newcodes7/%EC%98%A4%EC%9E%89-%EC%99%9C-%EC%BA%90%EC%8B%9C%EA%B0%80-%EC%95%88-%EC%82%AC%EB%9D%BC%EC%A7%80%EC%A7%80)
- [검색어 자동완성 100ms 내에 응답하기](https://velog.io/@newcodes7/%EA%B2%80%EC%83%89%EC%96%B4-%EC%9E%90%EB%8F%99%EC%99%84%EC%84%B1-100ms-%EB%82%B4%EC%97%90-%EC%9D%91%EB%8B%B5%ED%95%98%EA%B8%B0)
- [사용자의 검색어를 이해해보자](https://velog.io/@newcodes7/%EC%82%AC%EC%9A%A9%EC%9E%90%EC%9D%98-%EA%B2%80%EC%83%89%EC%96%B4%EB%A5%BC-%EC%9D%B4%ED%95%B4%ED%95%B4%EB%B3%B4%EC%9E%90)

**홍보 글**
- [군대에서 3개월 동안 만든 프로젝트를 소개합니다 (Velog)](https://velog.io/@newcodes7/%EA%B5%B0%EB%8C%80%EC%97%90%EC%84%9C-3%EA%B0%9C%EC%9B%94-%EB%8F%99%EC%95%88-%EB%A7%8C%EB%93%A0-%ED%94%84%EB%A1%9C%EC%A0%9D%ED%8A%B8%EB%A5%BC-%EC%86%8C%EA%B0%9C%ED%95%A9%EB%8B%88%EB%8B%A4)
- [새로워진 NewCodes를 소개합니다 (Velog)](https://velog.io/@newcodes7/%EC%83%88%EB%A1%9C%EC%9B%8C%EC%A7%84-NewCodes%EB%A5%BC-%EC%86%8C%EA%B0%9C%ED%95%A9%EB%8B%88%EB%8B%A4)
- [OKKY](https://okky.kr/articles/1547223) · [Careerly](https://careerly.co.kr/qnas/10685) · [인프런 블로그](https://www.inflearn.com/blogs/13300)
