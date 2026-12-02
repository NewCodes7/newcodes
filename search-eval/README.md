# search-eval: NewCodes 검색 정확도 평가

NewCodes 검색은 BM25와 벡터 검색 점수를 섞는 하이브리드입니다. 2026-08-05부터 08-20까지 3주 동안의 검색 작업은 전부 속도 개선이었고, 그동안 정확도는 재지 않았습니다. 하이브리드를 만든 이유는 정확도였으므로, 운영 중인 검색에서 하이브리드가 BM25 단독, 벡터 단독보다 실제로 관련 있는 글을 위에 올리는지 재려고 이 평가를 만들었습니다.

| 랭킹 | NDCG@10 | 하이브리드 − 이 랭킹 [95% CI] |
|---|---|---|
| 하이브리드 (운영 중) | **0.851** | — |
| 벡터 단독 | 0.792 | +0.059 [+0.030, +0.089] |
| BM25 단독 | 0.705 | +0.147 [+0.090, +0.206] |

- CI는 질의 50개 단위 paired bootstrap(B=10,000)입니다. 두 차이 모두 0을 포함하지 않습니다.
- 질의가 길어질수록 BM25가 무너집니다. 층별 NDCG@10이 SIMPLE 0.927에서 SPECIFIC 0.600으로 떨어집니다. 벡터는 0.816에서 0.786으로 완만합니다.
- 한 단어 질의에서는 BM25 단독(0.927)이 하이브리드(0.920)와 비슷합니다. 이 층의 BM25 가중치를 0.5에서 0.65로 올리면 NDCG@10이 +0.028 오르지만, 95% CI 하한이 −0.005로 0을 포함해 운영값은 바꾸지 않았습니다.

방법: 질의 50개 × 랭킹 3개의 상위 10건 합집합 950쌍을 Claude Sonnet 4.6(AWS Bedrock)이 0~3점으로 판정했습니다. 판정자는 근거 인용 검증, 20% 재판정, 제가 직접 한 블라인드 채점 60쌍으로 점검했습니다.

상세 결과: [results/2026-08-22-baseline.md](results/2026-08-22-baseline.md) · 가중치 스윕: [results/2026-08-22-sweep.md](results/2026-08-22-sweep.md) · 설계와 진행 기록: [docs/testing/SEARCH_ACCURACY_EVAL_DESIGN.md](../docs/testing/SEARCH_ACCURACY_EVAL_DESIGN.md)

---

## 방법

| 항목 | 내용 |
|---|---|
| 질의 | 50개 = 5개 층 × 10개. SIMPLE(1단어), MODERATE(2단어), COMPLEX(3단어 이상), SPECIFIC(기업명 없는 구체적 질문), CORPORATION(특정 기업을 지목한 질문). 2026-08-22 동결(`queries.json` v3) |
| 랭킹 3개 | 운영 검색 API 응답 한 번에서 복원합니다. 하이브리드 = API 반환 순서, BM25 단독 = `sourceBm25Rank`, 벡터 단독 = `sourceVectorRank`(교차 점수 계산 전 원본 후보 순위. 이 평가를 위해 응답에 추가, 커밋 `9f86949a`) |
| 판정 풀 | 질의마다 세 랭킹 상위 10건의 합집합. 950쌍, 고유 글 763개 |
| 판정 입력 | 질의, 제목, 발행 기업, 카테고리, 질의와 가까운 본문 청크(로컬 BM25 근사 상위 3 ∪ 앱 벡터 상위 3, 최대 5개, 약 4,500자 예산). 어느 랭킹에서 왔는지는 넣지 않습니다 |
| 발췌 방식 선택 | 글 앞 1,200자와 위 방식을 100쌍으로 A/B 했습니다. 사전 규칙은 "평균 등급 차 < 0.15이고 κ ≥ 0.70이면 앞 1,200자를 쓴다"였고, 결과가 평균 등급 차 0.24, κ 0.647이라 질의 관련 발췌를 썼습니다 |
| 판정자 | Claude Sonnet 4.6(`global.anthropic.claude-sonnet-4-6`, AWS Bedrock). `messages.parse`와 pydantic 구조화 출력으로 relevance(0~3), evidence(발췌에서 글자 그대로 인용 1~3개), reason을 받습니다. 루브릭은 UMBRELA를 한국어 도메인에 맞춰 차용했습니다 |
| 비용 | 본판정 950건 $16.49(입력 3.83M, 출력 0.33M 토큰, $3/$15 per MTok로 계산). 재판정 190건 $3.25, 발췌 A/B 200건 $2.79는 별도 |
| 지표 | NDCG@10(선형 gain, 주 지표. 2^g−1 gain으로 바꿔도 하이브리드 우위의 순서와 유의성은 같음), P@5, pooled Recall@10, MRR. 관련 = 등급 ≥ 2. 질의 단위 paired bootstrap 95% CI(B=10,000, seed 20260822) |

## 파이프라인

```
collect → build_pool → fetch_docs / make_passages_sql → build_passages → judge → score / agreement / sample_human_anchor / sweep
```

경로는 `runs/<RUN_ID>/` 기준입니다. "필요한 것"이 비어 있으면 표준 라이브러리만으로 오프라인에서 돕니다.

| 스크립트 | 읽는 것 | 쓰는 것 | 필요한 것 |
|---|---|---|---|
| `probe_candidates.py` | `runs/candidates.json` | `runs/probe.jsonl` | 운영 검색 API (질의 후보 선정용) |
| `collect.py` | `queries.json` | `raw.jsonl`, `collect_meta.json` | 운영 검색 API |
| `build_pool.py` | `raw.jsonl` | `pool.json`, `pool_diagnostics.json` | |
| `fetch_docs.py` | `pool.json` | `docs.jsonl`(글 앞 1,200자, A/B 비교군) | 관리자 계정(JWT) |
| `make_passages_sql.py` | `pool.json` | `passages.sql` | 생성은 오프라인. 실행(`psql -f`)은 운영 DB → `chunks.csv`, `vec_top3.csv` |
| `build_passages.py` | `pool.json`, `chunks.csv`, `vec_top3.csv` | `judge_inputs.jsonl`, `passages_meta.json` | |
| `judge.py` | `judge_inputs.jsonl` | `judgments.jsonl`(`--mode ab`면 `judgments_ab.jsonl`) | Bedrock 키, anthropic, pydantic. 캐시 적중분과 `--reverify`는 불필요 |
| `ab_excerpt.py` | `judgments_ab.jsonl`, `docs.jsonl` | `ab_excerpt.json` | |
| `score.py` | `pool.json`, `judgments.jsonl` | `scores.json` | |
| `agreement.py` | `judgments.jsonl`(+ `human.jsonl`) | `agreement_*.json` | |
| `sample_human_anchor.py` | `judgments.jsonl`, `judge_inputs.jsonl` / `human.jsonl` | 표본·블라인드 시트 / `human_anchor_report.json` | |
| `sweep.py` | `raw.jsonl`, `judgments.jsonl` | `sweep.json` | |
| `merge_runs.py` | 여러 런의 `raw.jsonl`, `judgments.jsonl` | 합친 런 | T8용, 아직 쓰지 않음 |

## 판정자를 믿을 수 있나

| 검사 | 결과 |
|---|---|
| 근거 인용 검증 | 본판정 950건이 낸 인용 1,881개 중 1,819개(96.7%)가 **판정자에게 보여준 발췌**와 글자 단위로 일치합니다(공백과 따옴표·대시만 정규화). 원문 전체와 대조한 값이 아닙니다 |
| 자기 일치도 | 무작위 20%(190쌍)를 같은 입력으로 다시 판정. unweighted κ 0.949, 완전 일치 96.3%. 불일치 7건은 모두 한 등급 차이 |
| 인간 앵커 | 제가 직접 60쌍을 블라인드 채점(무작위 30, BM25 단독 15, 벡터 단독 15. 시트에 LLM 등급·순위·시스템 없음). 사전에 정한 게이트 통과. 사람과 LLM의 κ 0.31 |

- **인용 검증에 실패한 62개(3.3%)**는 대부분 내용이 아니라 형식 차이입니다. 떨어진 문장이나 발췌 두 개에 걸친 문장을 이어 붙였거나, 제목·발행 기업 같은 메타데이터를 인용했거나, 마크다운 이스케이프나 띄어쓰기가 다른 경우입니다. 나머지는 오타 교정, 글자 깨짐, 축약 같은 작은 수정입니다. 인용을 냈는데 하나도 검증되지 않은 판정은 5건(등급 0, 0, 1, 1, 2)입니다. 그중 등급 2 이상은 1건(`needsReview`)이고, 이 인용도 원문에는 있으며 문장 사이 공백만 다릅니다.
- **게이트**는 판정자의 오차가 결론을 뒤집는 방향인지 봅니다. 기준은 "사람 − LLM 평균 등급 차"가 BM25 단독 쌍에서 +0.35 이하, 벡터 단독 쌍에서 +0.40 이하(결론이 뒤집히는 이동량의 절반)입니다. 결과는 −0.120(n=25), −0.111(n=18)입니다. 둘 다 음수라, 판정자는 단독 랭킹에만 든 글을 오히려 사람보다 후하게 봤습니다. 위험한 방향(사람 > LLM)이 아닙니다.
- **κ 0.31**(무작위 30쌍, 완전 일치 50%)은 낮은 값입니다. 개별 글의 등급은 저와 자주 엇갈렸다는 뜻입니다. 문헌의 GPT-4o 대 사람 κ 0.308과 같은 수준이고, 60쌍 전체에서 등급이 다른 29건 중 27건은 한 등급 차이였습니다. 그래서 개별 등급 일치가 아니라 오차의 방향을 게이트로 삼았습니다. 사람 등급을 반영해 다시 계산해도 8개 비교(지표 4개 × 비교 2개)의 부호는 모두 그대로입니다(결과 문서 §5-3).

## 재현

### API 키 없이 다시 낼 수 있는 수치

커밋된 원본 응답, 판정, 사람 채점으로 표의 수치를 다시 낼 수 있습니다. 아래 명령은 Python 3.13.18에서 실행해 확인했습니다. **레포 루트에서** 실행합니다. 스크립트가 `search-eval/runs/...` 상대 경로를 쓰기 때문입니다. `RUN_ID` 기본값이 스크립트마다 달라(`2026-08-22b`, `2026-08-22c`, 실행 날짜) 항상 `RUN_ID=2026-08-22c`를 붙입니다.

```bash
python3 -m unittest discover -s search-eval -p 'test_*.py'   # 테스트 88개, 네트워크 없음

RUN_ID=2026-08-22c python3 search-eval/score.py              # NDCG@10 0.8513 / 0.7046 / 0.7924 + CI
RUN_ID=2026-08-22c python3 search-eval/agreement.py          # 자기 일치도 κ 0.9494
RUN_ID=2026-08-22c python3 search-eval/sample_human_anchor.py \
    --report search-eval/runs/2026-08-22c/human.jsonl        # 게이트 −0.120 / −0.111, κ 0.3098

gunzip -k search-eval/runs/2026-08-22c/raw.jsonl.gz          # sweep.py는 압축을 푼 raw.jsonl을 읽는다
RUN_ID=2026-08-22c python3 search-eval/sweep.py              # SIMPLE 0.5 → 0.65: +0.0283

git status --short   # 결과 JSON을 커밋본 위에 다시 쓴다. 아무것도 안 나오면 같은 값이다
```

`score.py`, `agreement.py`, `sweep.py`는 `--out 경로`로 다른 곳에 쓸 수도 있습니다.

판정 입력과 인용 검증까지 다시 만들려면 다음을 이어서 실행합니다. LLM은 호출하지 않습니다.

```bash
gunzip -k search-eval/runs/2026-08-22c/chunks.csv.gz search-eval/runs/2026-08-22c/vec_top3.csv.gz
RUN_ID=2026-08-22c python3 search-eval/build_pool.py         # pool.json 950쌍 재생성
RUN_ID=2026-08-22c python3 search-eval/build_passages.py     # judge_inputs.jsonl 재생성
RUN_ID=2026-08-22c python3 search-eval/judge.py              # "대상 0건"이면 재생성한 입력 950건이 모두 판정 캐시(발췌 해시 포함)와 일치
RUN_ID=2026-08-22c python3 search-eval/judge.py --reverify   # 인용 검증만 다시 계산
python3 -c "import json; r=[json.loads(l) for l in open('search-eval/runs/2026-08-22c/judgments.jsonl', encoding='utf-8')]; r=[x for x in r if x['trial']==1]; print(sum(x['groundedCount'] for x in r), '/', sum(len(x['evidence']) for x in r))"   # 1819 / 1881
```

`judge.py`는 캐시에 없는 쌍이 있을 때만 Bedrock을 부르고, 키가 없으면 호출 전에 멈춥니다.

읽을 때 주의할 점:

- `judgments.jsonl`에는 본판정(trial 1) 950행과 재판정(trial 2) 190행이 함께 있습니다. `judgments_meta.json`과 `--reverify` 출력은 둘을 합친 값(1,140건, $19.74, 인용 2,162/2,240)입니다. 표의 수치는 trial 1만 씁니다.
- 스윕의 95% CI는 `sweep.py`가 출력하지 않습니다. 질의별 NDCG@10을 `score.py`의 `paired_bootstrap`(seed 20260822, B=10,000)에 넣으면 [−0.0049, +0.0748]입니다. `results/2026-08-22-sweep.md`에는 상한이 +0.0764로 적혀 있는데, 별도로 계산한 값이라 조금 다릅니다. 하한과 결론은 같습니다.

### 외부에서 다시 할 수 없는 단계

| 단계 | 필요한 것 | 메모 |
|---|---|---|
| `probe_candidates.py`, `collect.py` | 운영 검색 API | 공개 API지만 호출이 운영 검색 로그에 남고, 코퍼스가 매일 바뀌어 같은 응답이 나오지 않습니다. 커밋된 `raw.jsonl.gz`가 유일한 원본입니다 |
| `fetch_docs.py` | 관리자 계정(`ADMIN_JWT_TOKEN` 또는 `PERF_ADMIN_EMAIL`·`PERF_ADMIN_PASSWORD`·`PERF_LOGIN_URL`) | 결과는 `docs.jsonl`로 커밋됨 |
| `passages.sql` 실행 | 운영 DB psql | 결과는 `chunks.csv.gz`, `vec_top3.csv.gz`로 커밋됨 |
| `judge.py` 새 판정 | `AWS_BEARER_TOKEN_BEDROCK` | 결과는 `judgments.jsonl`로 커밋됨. 캐시에 있는 쌍은 키 없이 건너뜁니다 |

## 의존성

- Python 3.14.4로 작성했고, 3.13.18에서도 테스트와 위 재현 명령이 통과합니다.
- `judge.py`로 새 판정을 돌릴 때만 외부 패키지가 필요합니다: `anthropic==1.0.0`, `pydantic==2.13.4`([requirements.txt](requirements.txt)). `search-eval/.venv`는 gitignore돼 있습니다.

  ```bash
  python3 -m venv search-eval/.venv && search-eval/.venv/bin/pip install -r search-eval/requirements.txt
  ```

- 나머지 스크립트와 테스트는 표준 라이브러리만 씁니다. numpy, scipy, pandas, pytest는 쓰지 않습니다. bootstrap(`score.py`의 `paired_bootstrap`), Cohen's κ(`ab_excerpt.py`의 `kappa`), 발췌 선택용 BM25 근사(`build_passages.py`의 `Bm25`)는 직접 구현했습니다.

## 런 디렉터리

| 런 | 내용 | 상태 |
|---|---|---|
| `runs/2026-08-22` | 첫 수집. 응답에 원본 순위 필드가 없어, 교차 점수 계산이 덮어쓴 순위로 단독 랭킹을 복원했고 벡터 단독 랭킹이 오염됐습니다. 풀 1,174쌍 | **무효.** 수정 전후 비교용으로만 남김 |
| `runs/2026-08-22b` | 원본 순위 필드를 추가한 뒤 재수집. 풀 949쌍. 이 데이터로 판정 발췌를 만들다 중복 청크를 발견 | **판정에 쓰지 않음.** 중복 제거 전후 비교용으로 남김 |
| `runs/2026-08-22c` | 운영 DB의 중복 청크를 지운 뒤 재수집(2026-08-22 22:16 KST). 풀 950쌍 | **최종.** 판정, 점수, 인간 앵커, 스윕 모두 이 런 |
| `runs/2026-08-24-simple-ext` | T8: SIMPLE 질의 20개 추가 수집(`queries_simple_ext.json`), 풀 327쌍 | **보류.** 운영 DB 추출 전에 멈춤, 판정 없음 |

`runs/` 바로 아래의 `candidates*.json`, `probe*.jsonl`은 질의 세트를 고를 때 쓴 후보와 탐색 결과입니다. 압축하지 않은 `raw.jsonl`, `chunks.csv`, `vec_top3.csv`와 `judge_inputs.jsonl`은 gitignore돼 있고, 위 재현 명령으로 다시 만듭니다.

**평가 중에 찾은 운영 버그.** 판정 발췌를 만들다 질의 `동시성`과 글 14904의 벡터 상위 3청크가 `[0, 0, 27]`로, 같은 청크가 두 번 나왔습니다. `clova_article_chunk`에 `(article_id, chunk_index)` 유니크 제약이 없어 임베딩 배치가 두 번 돈 글의 청크가 통째로 중복돼 있었습니다. 운영 DB 기준 잉여 1,184행(글 100개, 전체 청크의 0.76%)이었습니다. 벡터 점수는 글마다 상위 3청크 평균이라 중복이 점수를 부풀립니다. 판정 전에 중복을 지우고 유니크 인덱스를 추가한 뒤([`V1_39__dedupe_chunks_and_unique_index.sql`](../src/main/resources/db/migration/V1_39__dedupe_chunks_and_unique_index.sql), [`chunk_dedup_inspect.sql`](../chunk_dedup_inspect.sql), [`chunk_dedup_apply.sql`](../chunk_dedup_apply.sql)) 다시 수집했습니다. 22b와 22c를 비교하면 상위 10건 집합 일치율이 BM25 100%, 하이브리드 99.6%, 벡터 99.4%로 랭킹 영향은 1% 미만이었습니다. 그래서 위 수치는 모두 수정 후 데이터이고, 수정 전 정확도는 재지 않았습니다. 상세는 설계 문서 §7-6에 있습니다.

## 한계

- **이 평가는 "속도 작업이 정확도를 해치지 않았다"를 보여주지 못합니다.** 속도 작업 전 시점의 수치가 없습니다. 이 결과는 이후 변경을 비교할 기준선입니다.
- **pooled Recall은 진짜 recall이 아닙니다.** 분모가 세 랭킹 상위 10건 합집합 안의 관련 글뿐이라, 세 랭킹이 모두 놓친 글은 세지 않습니다. 세 랭킹끼리 비교할 때만 의미가 있습니다.
- **층당 질의가 10개입니다.** 층별 수치는 방향을 보는 용도입니다. 결론은 50개 전체 기준입니다.
- **판정자는 LLM 하나입니다.** 교차 모델(Gemini) 판정은 하지 않았습니다. 판정자는 3점을 후하게 줍니다(LLM이 3점을 준 20쌍 중 10쌍을 제가 2점으로 내림). 짧은 질의에는 후하고 긴 질의에는 엄격해, 층 사이 절대값 비교는 부풀려져 있습니다.
- **인간 앵커는 시스템을 만든 제가 혼자 채점했습니다.** 시트로 블라인드를 지켰지만 완전하지는 않습니다. 채점 시간이 앞 20쌍 중앙값 31초에서 뒤 20쌍 8초로 줄었습니다. 게이트 기준은 채점 전에 정했지만 결과와 같은 커밋(`36859c94`)으로 올라가, git 기록으로는 순서를 보여줄 수 없습니다.
- **CORPORATION 질의 2개는 판정 풀 안에 관련 글이 없습니다.** 코퍼스에 글이 없는 것인지 세 랭킹이 모두 놓친 것인지 구분하지 못했습니다.
- **동점 순서가 실행마다 같지 않습니다.** 22b와 22c 사이에 BM25 동점 두 글의 9위와 10위가 바뀐 사례가 있습니다. 이번 결과에는 영향이 없지만 회귀 게이트로 쓰면 흔들림이 섞입니다.
- **T8(SIMPLE 질의 10개 → 30개 확장)은 보류 중입니다.** 스윕 CI를 좁히려고 시작했으나 운영 DB 추출 단계 전에 멈췄습니다.

## 데이터 고지

`runs/*/docs.jsonl`(글 앞부분 발췌)과 `runs/*/chunks.csv.gz`(평가에 쓴 글의 본문 청크)에는 여러 회사 기술 블로그 글의 본문 일부가 들어 있습니다. `judgments*.jsonl`의 근거 인용, `pool.json`과 `raw.jsonl.gz`의 제목과 요약도 원문에서 왔습니다. 저작권은 각 글의 작성자와 회사에 있고, 이 파일들은 평가를 재현하기 위한 연구용으로만 둡니다. 삭제를 원하시면 GitHub 이슈로 알려 주세요. 해당 글을 지우거나 본문 파일을 내리겠습니다. 본문 파일이 없어도 `score.py`, `agreement.py`, `sweep.py`, `sample_human_anchor.py --report`의 재현에는 지장이 없습니다. 인용 검증을 다시 계산할 때만 `chunks.csv.gz`가 필요합니다.
