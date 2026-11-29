# 달마 (Daruma)

**HSKSwap에서 거래하는 작고 친절한 트레이딩 에이전트입니다. 당신이 쉬운 말로 정한 한도 안에서만 거래하고, 행동하기
전에 무엇을 할지 먼저 기록하며, 결과가 나오면 두 번째 눈을 그려 넣습니다.**

[English](README.md)

달마 인형은 목표를 세울 때 한쪽 눈을, 목표를 이루었을 때 다른 쪽 눈을 그립니다. 달마는 모든 결정을 거래하기 전에
스스로 매긴 확률과 함께 HSK Chain에 기록하고, 이후 실제 결과에 비추어 정산합니다. 거래하지 않기로 한 결정도
똑같이 기록하고 정산하며, 얼마나 자주 맞았는지가 얼마나 크게 거래할 수 있는지를 정합니다.

HSK Chain Horizon Hackathon 서울의 AI 에이전트 트레이딩 트랙 출품작입니다.

## 현재 상태

개발 중입니다. 컨트랙트는 HSK Chain 테스트넷에 배포되었고 소스 코드가 검증되었습니다. 메인넷에는 아직 아무것도
없으며, 에이전트와 앱은 완성되지 않았습니다. 그래서 이 문서에는 결과가 없습니다. 이 문서의 모든 주장은
`pnpm claims:check`로 검증됩니다.

| 테스트넷 컨트랙트 | 주소 |
|---|---|
| 볼트 | <!--f:testnet-vault-->0x58767cdfc12aa4b289f2cb330b35960058db58fa<!--/f--> |
| 결정 장부 | <!--f:testnet-book-->0x7d0a905327634f0e48b88bf44518f9c5fff61684<!--/f--> |
| 기준 가격 피드 | <!--f:testnet-feed-->0xf08ce1b29ac6fe7bcac993738c19484fa66e5592<!--/f--> |

전체 기록은 `deployments/`에 있고, 체인과 대조해 확인하는 방법은 `docs/DEPLOY.md`에 있습니다.

## 기반 기술

- HSK Chain 메인넷(체인 ID <!--f:chain-mainnet-->177<!--/f-->)과 테스트넷(체인 ID <!--f:chain-testnet-->133<!--/f-->).
- Uniswap V3 기반의 HSKSwap. HSKSwap 자체의 SwapRouter02와 공식 SDK 패키지를 통해 거래합니다.

## 주장을 정직하게 유지하는 방법

이 문서의 모든 숫자는 표시로 감싸져 있고, `scripts/claims-check.mts`가 출처에서 다시 계산합니다. 다시 계산할 수
없는 숫자가 있으면 검사는 실패합니다. 주장과 그 검증 방법의 목록은 `docs/claims.md`에 있습니다.

## 크레딧

달마는 다른 사람들의 작업 위에 만들어졌으며, 허락을 받아 사용합니다.

- 저장소 도구(린트, 포맷, 주장 검사기 구조)는 Lingxi에서 가져와 고쳤습니다.
- OpenZeppelin Contracts (MIT 라이선스), 릴리스 <!--f:openzeppelin-version-->5.4.0<!--/f-->을 서브모듈로 고정해 사용합니다.
- Foundry 테스트 라이브러리 forge-std (MIT 또는 Apache-2.0 라이선스), 서브모듈로 고정해 사용합니다.
- Uniswap v4-core, 릴리스 <!--f:v4core-version-->4.0.0<!--/f-->을 서브모듈로 고정해 사용합니다. MIT 라이선스인 `TickMath`와
  `FullMath` 라이브러리(그리고 이들이 가져오는 두 보조 파일)만 금고의 가격 계산에 씁니다.
- HSKSwap의 공식 SDK 패키지를 수정 없이 게이트웨이의 의존성으로 씁니다. `@hskswap/sdk-core`(MIT)와
  `@hskswap/smart-order-router`(GPL)이며, 후자는 모든 견적의 두 번째 의견입니다.
- 게이트웨이의 HTTP 계층은 Hummingbot Gateway(Apache-2.0 라이선스)의 방식을 따릅니다. TypeBox 스키마를 쓰는 Fastify
  라우트, 재시도하는 RPC 프록시, 정해진 오류 코드 집합입니다. viem(MIT 라이선스) 위에 만들었습니다.
- 토큰 안전 검사의 포크 관리자와 매수 후 매도 시험은 같은 저자의 이전 프로젝트 Aletheia에서 가져와 HSKSwap과
  USDT에 맞게 고쳤습니다.
- 가격 기록기의 프레임 단위 기록과 재생 방식은 같은 저자의 이전 프로젝트 PaperPit을 따릅니다.
- 검증 통계(디플레이티드 샤프 비율, CSCV로 구한 백테스트 과적합 확률, 퍼지 교차 검증, 해시로 이어진 시행 원장)는
  저자 자신의 트레이딩 연구에서 시험과 함께 가져왔습니다. 그 시험은 scikit-learn(BSD 라이선스)과 purgedcv(MIT)를
  독립적인 기준으로 삼아 결과를 비교합니다.

가져온 부분이 늘어날 때마다 이 목록도 늘어나며, 각 항목은 출처를 밝힙니다.

## 라이선스

MIT. `LICENSE`를 보세요.
