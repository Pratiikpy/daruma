<p align="center">
  <img src="docs/media/logo.png" width="112" alt="Daruma, a red daruma doll face with one eye painted">
</p>

<h1 align="center">Daruma (다루마)</h1>

<p align="center">
  <b>사용자가 정한 한도 안에서만 움직이고 모든 단계를 증명하는, HSKSwap용 트레이딩 에이전트입니다.</b><br>
  한도는 한국어나 영어로 말하듯 정하고, 에이전트는 행동하기 전에 결정을 HSK Chain에 먼저 약속하며,<br>
  무엇을 했고 무엇을 거절했는지 누구나 확인할 수 있습니다.
</p>

<p align="center">
  <a href="https://github.com/Pratiikpy/daruma/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Pratiikpy/daruma/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-blue">
  <img alt="HSK Chain testnet 133" src="https://img.shields.io/badge/HSK%20Chain-testnet%20133-C8372D">
  <img alt="Track 1: AI Agent Trading" src="https://img.shields.io/badge/Track%201-AI%20Agent%20Trading-1F2A44">
  <img alt="Interface languages" src="https://img.shields.io/badge/UI-English%20%2B%20%ED%95%9C%EA%B5%AD%EC%96%B4-2E7D32">
</p>

<p align="center">
  <a href="https://daruma.knole.me"><b>라이브 앱</b></a> ·
  <a href="https://youtu.be/Uoy3unSMALo"><b>데모 영상</b></a> ·
  <a href="https://daruma.knole.me/proof"><b>직접 깨 보기</b></a> ·
  <a href="https://congruous-neighbor-289.notion.site/Daruma-A-trading-agent-that-stays-inside-your-limits-and-proves-every-step-42adfbac05cc81189ba5c1a086219ee4"><b>전체 소개글</b></a> ·
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://youtu.be/Uoy3unSMALo"><img src="docs/media/cover.png" width="880" alt="Daruma launch film"></a>
</p>

> **HSK Chain Horizon 해커톤(서울) · AI 에이전트 트레이딩 트랙.** HSK Chain 테스트넷의 테스트 자금으로 돌아갑니다. 투자 조언이 아닙니다.

다루마 인형은 목표를 정할 때 한쪽 눈을, 이루었을 때 나머지 눈을 그려 넣습니다. 다루마도 같은 방식으로 일합니다. 모든
결정은 거래 전에 에이전트가 풀의 과거 가격에서 잰 확률과 함께 체인에 약속되고, 그 뒤에 공개되며, 실제로 일어난 일과 대조해
정산됩니다. 거래하지 않기로 한 결정도 똑같이 약속되고 정산되므로, 기록에는 한 일뿐 아니라 하지 않기로 한 일도
남습니다.

## See it

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/limits-korean.jpg" alt="내 말로 정하는 한도"><br><sub><b>내 말로 정하는 한도</b><br>한국어로 정하고, 내 지갑의 서명으로만 적용됩니다</sub></td>
    <td width="50%" valign="top"><img src="docs/media/rule-cost.jpg" alt="체결마다 항목별로"><br><sub><b>체결마다 항목별로</b><br>수수료, 가격 영향, 가스를 금고의 기준가에 비춰 보여 줍니다</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/ask.jpg" alt="왜 그랬는지 물어보기"><br><sub><b>왜 그랬는지 물어보기</b><br>서명된 기록으로 답하고, 모든 줄이 출처 항목을 밝힙니다</sub></td>
    <td width="50%" valign="top"><img src="docs/media/decision-refusal.jpg" alt="거절도 먼저 약속하고 나중에 정산"><br><sub><b>거절도 먼저 약속하고 나중에 정산</b><br>제시한 확률, 작동한 관문, 정산</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/attack.jpg" alt="직접 깨 보기"><br><sub><b>직접 깨 보기</b><br>실제 금고에 대한 열한 가지 공격 중 열 가지를 컨트랙트가 직접 이유를 대며 거절</sub></td>
    <td width="50%" valign="top"><img src="docs/media/verify-tamper.jpg" alt="브라우저에서 기록 검증"><br><sub><b>브라우저에서 기록 검증</b><br>한 바이트만 바꿔도 바로 그 항목에서 체인이 끊깁니다</sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/media/desk.jpg" alt="데스크"><br><sub><b>데스크</b><br>자산가치, 포지션, 위험, 작동 중인 보호 장치, 스프레드 감시</sub></td>
    <td width="50%" valign="top"><img src="docs/media/landing.jpg" alt="실시간 금고"><br><sub><b>실시간 금고</b><br>블록마다 HSK Chain에서 읽으며, 보는 데 지갑이 필요 없습니다</sub></td>
  </tr>
</table>

## 바로 써 보기

보는 데는 설치도 지갑도 필요 없습니다. 아래는 모두 라이브 사이트에 있습니다.

| | | |
|---|---|---|
| **왜 그랬는지 묻기** | **직접 깨 보기** | **기록 검증하기** |
| [채팅](https://daruma.knole.me/chat)에서 *"왜 거래 안 했어?"*라고 묻고, 각 줄이 가리키는 기록 항목을 열어 보세요. | [증명 페이지](https://daruma.knole.me/proof)에서 *열한 가지 모두 실행*을 누르면 정상 거래 하나는 통과하고 공격 열 가지는 거절됩니다. | 같은 페이지에서 *내 브라우저에서 검증*, 이어서 *한 바이트 바꾸기*를 누르면 그 항목에서 실패합니다. |

## 트레이딩 트랙이 요구하는 것과 다루마의 답

| 과제가 요구하는 것 | 다루마 | 보기 |
|---|---|---|
| HSKSwap에서 자율적으로 거래 | 에이전트 루프가 사람 없이 돌고, 모든 스왑은 금고를 거치며 금고가 라우터 호출을 직접 만듭니다(HSKSwap 공식 SDK와 SwapRouter02). 상시 주문도 알아서 체결합니다. | [데스크](https://daruma.knole.me/desk) |
| 시장 감시, 온체인 데이터 분석 | 풀 가격과 평균, 여러 거래소에서 합성한 세계 가격(APRO는 두 번째 확인), 모두 같은 블록에서 읽고, 풀마다 왕복 비용 전체를 곁들인 스프레드 감시를 둡니다. | [알아낸 것](#알아낸-것) |
| 신호 발굴 | 모든 아이디어는 시험 전에 등록하고 실패하면 공개적으로 폐기합니다. 시험한 방향성 아이디어는 손실이라 에이전트는 거래하지 않습니다. | [알아낸 것](#알아낸-것) |
| 차익거래와 스프레드 포착 | 이익이 아니면 되돌려지는, 포크 테스트를 거친 단일 트랜잭션 차익거래 실행기와, 수수료가 이익을 넘는 차익거래를 거절하는 관문. | [알아낸 것](#알아낸-것) |
| 엄격한 위험 관리와 손절 | 커널 관문, 이어서 체인에서 금고가 다시 확인. 누구나 발동할 수 있는 손절·추적 손절·익절, 일일 손실 한도, 데드맨 규칙. | [증명](https://daruma.knole.me/proof) |
| 포지션과 손익을 실시간으로 보여 주는 채팅 | 채팅, 라이브 카드, 데스크가 블록마다 체인에서 읽고, 모든 수치는 출처를 밝힙니다. | [채팅](https://daruma.knole.me/chat) |
| 대화로 규모·빈도·위험·자산 조정 | 한도와 상시 주문을 말로 정하고, 내 지갑의 서명으로만 적용됩니다. | [한도](https://daruma.knole.me/limits) |

## 하는 일

- **돈은 사용자 자신의 금고에 머뭅니다.** 사용자가 소유한 컨트랙트가 자금을 보관합니다. 에이전트의 키는 금고의 검사를
  거친 스왑, 한도 좁히기, 새 매수 멈추기, 생존 신호 보내기만 할 수 있습니다. 출금하거나, 한도를 느슨하게 하거나, 풀을
  추가하거나, 금고의 주인을 바꿀 수는 없습니다(`contracts/src/MandateVault.sol`). 자금을 지갑이 아니라 금고에 두는 이유는,
  매수한 뒤의 포지션을 지키는 규칙이 그 포지션을 컨트랙트가 보고 팔 수 있는 곳에 있어야 하기 때문입니다. 하루 손실 한도는
  금고의 가치로 재고, 손절이나 멈춘 에이전트는 누구든 포지션을 닫을 수 있게 합니다.
- **한도는 말로 정합니다.** 대화창에 "덜 자주 거래해"나 "한 번에 이십 USDT보다 많이 넣지 마"라고 쓰면 대화가 제안 카드를
  만듭니다. 대화도 에이전트도 그 카드에 서명할 수 없습니다. 더 좁은 한도는 사용자의 지갑이 서명하는 즉시
  적용됩니다. 더 느슨한 한도는 금고에 정해진 대기 시간 동안 기다리며, 그동안 언제든 취소할 수 있습니다.
- **모든 결정은 거래 전에 약속됩니다.** 에이전트는 하려는 일을 체인의 결정 장부에 먼저 적고, 거래하고, 공개하며, 장부는
  그 뒤의 가격과 대조해 결정을 정산합니다. 얼마나 맞혔는지의 기록이 에이전트가 거래할 수 있는 규모를 정합니다.
- **금고가 거래를 다시 검사합니다.** 에이전트가 무엇을 결정하든, 금고는 사용자의 한도를 벗어나거나, 외부 가격과 너무
  동떨어졌거나, 에이전트가 신호를 멈춘 뒤의 스왑을 스스로 거부합니다.
- **없는 가격을 풀의 현재가로 대신하지 않습니다.** 풀의 현재가는 스왑 한 번으로 움직일 수 있는 유일한 가격이라, 기준 가격이
  없을 때 그것으로 돌아가는 방어는 아무것도 지키지 못합니다. Daruma는 외부 가격, 풀의 평균, 견적 중 하나가 없거나 오래되었거나
  끊기면 거래를 거부하고 이유를 기록합니다. 가치를 매길 수 없는 수치, 예를 들어 HSK 풀의 평균이 없을 때의 가스비는 현재가로
  대체하지 않고 빼고 표시합니다. 어떤 가격 경로든 그렇게 하지 않으면 실패하는 시험은
  `core/tests/test_no_spot_fallback.py`입니다.
- **누구나 확인할 수 있습니다.** 증명 페이지는 에이전트의 서명된 기록을 브라우저에서 다시 계산하고, 최신 블록에서 실제
  호출로 금고를 깨뜨려 보게 하며, 어떤 판정이든 다시 실행합니다. 읽는 데 계정도 지갑도 필요 없습니다.

## 알아낸 것

에이전트의 유일한 방향성 아이디어는 거래가 허락되기 전에 시험되며, 그 증거는 커밋되어 있습니다.

- **HSKSwap이 외부 가격보다 낮을 때 WHSK를 사는 것은 손해입니다.** HSK Chain 메인넷에서 <!--f:twin-hours-->22.2<!--/f-->시간
  동안 기록한 <!--f:twin-frames-->166<!--/f-->개의 프레임에서, 한도 없이 이 아이디어를 거래하면 가장 촘촘한 설정에서
  <!--f:twin-ungoverned-trades-->21<!--/f-->번 거래해 <!--f:twin-ungoverned-loss-->4.82<!--/f--> USDT를 잃었습니다. 다루마의
  관문 아래에서는 같은 신호로 <!--f:twin-governed-trades-->4<!--/f-->번 거래해
  <!--f:twin-governed-loss-->0.55<!--/f--> USDT를 잃었습니다. 시험한 <!--f:twin-hsk-settings-->12<!--/f-->가지 설정 모두에서
  손해였으므로 에이전트는 이 아이디어로 거래하지 않으며, 데스크에 그렇게 밝힙니다. ETH와 BTC에 대한 같은 아이디어는 한
  번도 신호를 내지 않았습니다. 증거: [`evidence/view/twin.json`](evidence/view/twin.json). 아래 명령이
  [`evidence/raw/177`](evidence/raw/177)의 원본 프레임에서 이를 다시 계산합니다.
- **풀은 싼 것이 아니라 오래 멈춰 있는 경우가 많습니다.** 가격 차이 관찰은 각 풀의 가격을 외부 가격과 왕복 비용 전체와
  함께 기록합니다. 커밋된 가장 최근 프레임(메인넷 블록 <!--f:spread-block-->30,818,295<!--/f-->)에서 보인 모든 가격
  차이는 몇 분 동안 아무 스왑도 움직이지 않은 풀에서 나온 것이었습니다. 에이전트는 어느 풀도 거래하지 않았습니다. WHSK는
  거래하지 않기로 했고 나머지는 지켜보기만 했습니다. 증거: [`evidence/raw/177`](evidence/raw/177)의 그 프레임이며, 아래 두 번째 명령이 모든 수치를 출력합니다.
- **HSKSwap과 다른 거래소 사이의 차익거래는 아직 가스비를 벌지 못합니다.** 같은 프레임에서 실행 가능한 가장 좋은
  차익거래는 <!--f:spread-arb-gas-->0.011996<!--/f--> USDT의 가스비에 비해 <!--f:spread-arb-gross-->0.000345<!--/f--> USDT를
  벌었을 것이므로 커널이 거부했습니다. 실행기는 만들어졌고 포크에서 시험되었으며, 가스비만큼의 차이를 기다립니다.
- **결정 하나는 가스 약 백만을 쓰며, 커널은 이제 그 측정값으로 가격을 매깁니다.** 테스트넷 복사본의 실제 경로에서 내린
  결정 두 건은 약속, 공개, 스왑, 정산에 가스를 최대 <!--f:gas-cycle-measured-->1,060,158<!--/f--> 썼고, 이는 영수증에서
  읽은 값입니다. 커널은 결정 하나를 그보다 낮게 잡고 있었으므로, 거래 대비 가스 비율 한도가 말한 것보다 느슨했습니다. 이제
  측정값에 따라 결정 하나를 <!--f:gas-cycle-priced-->1,328,750<!--/f--> 가스로 잡습니다(수정된 값). 블록
  <!--f:gas-mainnet-block-->30,871,194<!--/f-->의 메인넷 기본 수수료와 HSK 가격으로 측정된 결정 하나는
  <!--f:gas-mainnet-fee-->0.042<!--/f--> USDT이므로, 커널이 허용하는 가장 작은 매수는
  <!--f:gas-smallest-buy-->2.64<!--/f--> USDT입니다. 증거: [`evidence/gas`](evidence/gas).
- **모든 가설은 시험 전에 등록되었습니다.** 시도 등록부([`evidence/registry/trials.jsonl`](evidence/registry/trials.jsonl))는
  해시로 이어져 있어, 시도한 모든 설정이 그 결과보다 먼저 기록되므로 실행 하나를 조용히 빼 버릴 수 없습니다.

커밋된 프레임에서 트윈과 가격 차이 관찰의 프레임을 다시 계산하려면:

```sh
uv run --project core python -m daruma_core.analysis twin --seeds 1000 --check
uv run --project core python -m daruma_core.execution evidence/raw/177 --at 1795983725051
```

## 바로잡은 것

증거가 틀렸다고 보여 준 다루마 자신의 주장과, 그 뒤에 바뀐 것입니다.

- **출처를 빼면 외부 가격의 범위가 넓어질 수 있습니다.** 초기의 한 시험은 동떨어진 거래소를 빼면 융합 가격의 범위가
  좁아지기만 한다고 주장했습니다. 중앙값으로 자르는 방식에서는 틀린 말입니다. 중앙값이 움직여 다른 출처를 다시 받아들일
  수 있기 때문입니다. 이제 속성 시험은 실제로 성립하는 것을 확인합니다(`core/tests/test_reference.py`).
- **아무것도 제한하지 않던 가중치 상한.** 한 거래소의 가중치에 대한 첫 상한은 한 거래소가 압도할 때 아무 일도 하지
  않았습니다. 이제는 물 채우기 방식으로 풀며, 한 곳이 깊이를 거의 다 가진 경우로 시험합니다.
- **APRO는 HSK만 발표하지 않습니다.** 초기 메모에는 HSK Chain의 APRO 피드가 HSK만 다룬다고 적었습니다. 실제로는 BTC와
  ETH의 달러 가격도 발표하며, 다루마는 셋 모두를 느린 두 번째 확인으로 읽습니다(`core/tests/test_world_pools.py`).
- **반올림되어 사라진 가스비.** 차익거래 검사는 거래의 가스비를 USDT로 환산하며 내림했기 때문에, 아주 싼 가스비가 영이
  되어 어떤 거래도 맞출 수 없는 수수료 상한으로 이익 검사를 통과했습니다. 이제 가스비는 올림하며, 커널은 가스비를 매길
  수 없는 거래를 거부합니다(`core/tests/test_kernel_arb.py`).
- **페이퍼 모드의 가스비가 지나치게 쌌습니다.** 메인넷 포크는 빈 블록마다 기본 수수료를 낮추므로, 페이퍼 거래가
  메인넷 가스비의 아주 작은 일부만 냈습니다. 이제 포크는 메인넷의 기본 수수료에서 시작해 매초 그 값으로 유지됩니다
  (`core/tests/test_paper_sync.py`).

## 어디서 돌아가는가

- **HSK Chain 테스트넷**(체인 ID <!--f:chain-testnet-->133<!--/f-->), https://daruma.knole.me 에서 운영 중: 컨트랙트가 배포되었습니다. 결정 장부와 기준 가격
  피드는 탐색기에서 소스가 검증되었습니다. 금고와 라이브러리 다섯 개는 탐색기가 그만큼 큰 업로드를 받지 않아 아직
  검증되지 않았습니다. 에이전트는 그곳에서 사람 없이 돌아갑니다. 거래
  신호가 없어도 한 시간마다 결정을 내리며, 풀의 과거 가격에서 확률을 재고, 거래하지 않기로 한 결정도 거래처럼 약속되고
  공개되고 정산됩니다. 모든 결정은 증명 페이지에 있습니다.
- **페이퍼 모드**: HSK Chain 메인넷(체인 ID <!--f:chain-mainnet-->177<!--/f-->)을 포크한 위에서 제품 전체가 돌아가며,
  이름이 붙은 동기화 트레이더가 메인넷의 가격과 가스비를 유지합니다. 모든 화면과 모든 API 응답이 페이퍼라고 밝힙니다.
- **HSK Chain 메인넷**: 아직 배포하지 않았습니다.

| 테스트넷 컨트랙트 | 주소 |
|---|---|
| 금고 | <!--f:testnet-vault-->0xfac2ca70df72bfa6a1bf8745d606f59f93e1caeb<!--/f--> |
| 결정 장부 | <!--f:testnet-book-->0x5bf91f17a58b077bb061dab67547664a19921912<!--/f--> |
| 기준 가격 피드 | <!--f:testnet-feed-->0x5defdd862f1fd097cd71d21b9f03ae6f7051da7b<!--/f--> |

`deployments/`에 전체 기록이 있고, [`docs/DEPLOY.md`](docs/DEPLOY.md)가 이를 체인과 대조하는 방법을 보여 줍니다.

## 아직 하지 않는 것

- **언어 모델은 켜져 있지 않습니다.** 대화는 코드로 답하고 카드를 만들며, 모든 수치는 계산됩니다. 모델을 쓰는 두 번째
  경로는 만들어져 기록된 응답으로 시험되었고, 모델과 키를 정할 때까지 꺼져 있습니다.
- **결정 장부는 모든 주장을 똑같이 채점합니다.** 맞을 가능성이 낮다고 말한 주장이 맞는 것도 과감한 주장과 똑같이
  계산되므로, 쉬운 주장을 많이 하면 거래 규모를 정하는 보정 점수를 끌어올릴 수 있습니다. 에이전트는 풀의 과거 가격에서
  잰 확률로 한 시간에 한 번만 주장하지만, 컨트랙트는 아직 주장이 얼마나 많은 것을 말하는지 따지지 않습니다.
- **테스트넷의 가격 창은 짧습니다.** 계획은 풀의 평균 가격을 반 시간에 걸쳐 보도록 하지만, 테스트넷 풀은 몇 분의 기록만
  가지고 있어 금고는 있는 만큼만 평균을 냅니다.
- **사용자의 규칙은 최신 블록에서 읽습니다.** 확정된 블록이 아닙니다. 금고가 체결할 때 사용자의 가격을 다시 확인하므로,
  나중에 사라지는 블록 때문에 체결이 사용자의 가격보다 나빠질 수는 없습니다.
- **금고 자체의 소스는 아직 탐색기에서 검증되지 않았고,** 메인넷에서는 아직 아무것도 돌아가지 않습니다.

## 구성 한눈에 보기

```mermaid
flowchart LR
    U["You: words in the chat, a wallet signature"] --> C["Chat drafts a proposal card"]
    C --> V["Your vault on HSK Chain"]
    A["Agent loop: read, rule, commit, trade, reveal, settle"] --> K["Kernel gates and simulation"]
    K --> B["Decision book: committed before the trade"]
    K --> V
    V --> R["HSKSwap router: the vault writes the only call"]
    V --> G["Vault checks your limits again"]
    A --> L["Signed, hash-chained record"]
    L --> P["Proof page: verified in your browser"]
```

## 거래 하나가 이루어지는 과정

1. **읽기.** 에이전트는 풀, 여러 거래소의 외부 가격, 금고와 그 한도를 모두 한 블록에서 읽습니다.
2. **판정.** 커널의 관문들이 거래를 판정합니다. 신선도, 크기, 가격, 그날의 손실, 빈도, 비용, 에이전트 자신의 기록을
   봅니다. 거래는 보내기 전에 시뮬레이션됩니다. 모든 관문의 판정이 서명된 기록에 남습니다.
3. **약속.** 결정은 거래 전에 체인에 약속되며, 금고는 약속된 그 거래만 받아들입니다.
4. **다시 검사.** 금고가 체인에서 사용자의 한도를 한 번 더 검사하고, 벗어나는 것은 되돌립니다. 그 뒤 결정이 공개되고,
   나중에 이어진 가격과 대조해 정산됩니다.

## 직접 확인하기

- 증명 페이지는 서명된 기록을 브라우저에서 검증하고, 실제 호출로 금고를 시험하며, 판정을 다시 실행합니다.
- `pnpm claims:check`는 이 README의 모든 주장과 모든 숫자를 그 출처에서 다시 계산합니다.
- 위의 트윈 명령은 원본 프레임에서 가설 시험을 다시 계산합니다.

## 실행하기

CI가 쓰는 버전의 Node(`.github/workflows/ci.yml`), `package.json`이 정한 버전의 pnpm, 파이썬 패키지 관리자 uv, Foundry가
필요합니다. 포크 시험과 모의 모드에는 anvil <!--f:anvil-min-->1.10.1<!--/f--> 이상이 필요하며, 경로에 있는 anvil이 더 오래되었다면 `DARUMA_ANVIL`로
지정합니다(CI는 컨트랙트를 빌드하는 forge <!--f:forge-ci-->1.7.1<!--/f--> 옆에 따로 설치합니다). 모두 설치한 뒤 CI가 돌리는 모든 검사를 실행합니다:

```sh
pnpm install
pnpm ci:local
```

페이퍼 모드는 실제 배포와 같은 도구로 배포하고 설정한 제품 전체를 메인넷 포크 위에서 시작합니다:

```sh
uv run --project core python -m daruma_core.paper start
```

## 시험

아래 숫자는 모두 각 실행기의 목록에서 세었고 `pnpm claims:check`가 확인하므로, CI가 실행하는 개수와 같습니다.

| 종류 | 시험 수 | 다루는 것 |
|---|---|---|
| 단위 | <!--f:tests-unit-->1,892<!--/f--> | 커널, 계획기, 원장, 대화의 검사, 화면의 논리 |
| 속성 | <!--f:tests-property-->9<!--/f--> | 퍼징한 컨트랙트 호출과 가격 융합에 대해 생성한 입력 |
| 불변식 | <!--f:tests-invariant-->4<!--/f--> | 포크 위에서 무작위 호출 순서에 대한 금고의 규칙 |
| 포크 | <!--f:tests-fork-->180<!--/f--> | HSK Chain의 로컬 포크에서 전체 경로: 배포, 거래, 정산, 거부 |
| 장애 주입 | <!--f:tests-fault-->57<!--/f--> | 모든 중단 지점과 RPC 장애에서의 트랜잭션 엔진 |
| 실제 체인 | <!--f:tests-live-->85<!--/f--> | HSK Chain 자체에서 읽고, 체인 자신의 조회와 대조 |
| **합계** | **<!--f:tests-total-->2,227<!--/f-->** | |

포크 시험은 HSK Chain의 로컬 포크를 시작하는 시험이고, 실제 체인 시험은 실제 체인이나 거래소를 읽는 시험입니다. 시험
세션은 표시가 없는 둘 다를 거부하므로, 종류는 시험이 실제로 하는 일과 같습니다.

## 사용한 기술

- **HSK Chain과 HSKSwap:** SwapRouter02, QuoterV2, 집중 유동성 풀. HSKSwap 공식 SDK 패키지 `@hskswap/sdk-core`(MIT)와 `@hskswap/smart-order-router`는 수정 없이 게이트웨이의 의존성으로 씁니다. APRO 가격 피드는 두 번째 확인용으로 읽습니다.
- **컨트랙트:** Solidity와 Foundry. OpenZeppelin Contracts(MIT)는 <!--f:openzeppelin-version-->5.4.0<!--/f--> 릴리스로 서브모듈에 고정, forge-std(MIT 또는 Apache-2.0), Uniswap v4-core의 `TickMath`와 `FullMath`(MIT)는 <!--f:v4core-version-->4.0.0<!--/f-->에 고정해 금고의 가격 산술에 씁니다.
- **풀 수학:** Uniswap V3의 스왑 수학(MIT)을 파이썬으로 다시 구현해 HSKSwap 풀에 맞춰 차익거래 규모를 정확히 계산하고, HSKSwap의 quoter와 단위까지 일치함을 확인합니다.
- **에이전트 코어:** 파이썬(uv). **게이트웨이:** TypeScript(Fastify, viem). **앱:** Next.js, Playwright, Vitest.

## 라이선스

MIT. `LICENSE`를 보세요.
