---
version: alpha
name: 주장과 그림 하나형
description: 한 문장의 주장을 큰 그림 하나가 증명한다
colors:
  light:
    surface: "#fbfaf7"
    on-surface: "#1f2430"
    muted: "#666a75"
    line: "#dcd9d0"
    primary: "#a8431b"
    primary-soft: "#f8e6dc"
    link: "#a8431b"
    panel: "#fbfaf7"
    card: "#fbfaf7"
    table-head: "#fbfaf7"
    chart: "#a8431b"
    grid: "#dcd9d0"
    axis: "#666a75"
    ok: "#2f7a4a"
    ok-soft: "#e6f4ea"
    warn: "#8a5a00"
    warn-soft: "#fff4d6"
    no: "#b42318"
    no-soft: "#fbe9e7"
  dark:
    surface: "#17181d"
    on-surface: "#eceae4"
    muted: "#a3a4ab"
    line: "#34363f"
    primary: "#f0956c"
    primary-soft: "#3a241a"
    link: "#f0956c"
    panel: "#17181d"
    card: "#17181d"
    table-head: "#17181d"
    chart: "#f0956c"
    grid: "#34363f"
    axis: "#a3a4ab"
    ok: "#8fd4a8"
    ok-soft: "#163522"
    warn: "#ffd36b"
    warn-soft: "#3a2e12"
    no: "#ff8a80"
    no-soft: "#3a1a18"
typography:
  headline:
    fontFamily: system-ui
    fontSize: 1.65em
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: system-ui
    fontSize: 0.85em
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: system-ui
    fontSize: 0.68em
    fontWeight: 600
    lineHeight: 1.4
rounded:
  box: 6px
spacing:
  page: 1.8em
---

## Overview
사람 앞에서 설명하는 발표. 조사 결과, 실험, 추세처럼 그림으로 보여 줄 근거가 있을 때 쓴다. 자세한 말은 발표자가 채운다.

## Colors
따뜻한 흰 종이에 짙은 글. 강조색은 하나뿐이고 주장 옆의 세로줄과 차트의 첫 계열에 쓴다. 두 번째 계열은 파랑이다.

## Typography
주장 문장이 크다. 그 밖의 글은 그림 아래 한 줄뿐이고 회색이다.

## Layout
왼쪽 위에 주장, 그 아래 남는 자리를 차트 하나가 채운다. 차트 아래에 읽는 법 한 줄, 오른쪽 아래에 쪽 번호.

## Voice & Content Strategy
- 각 장은 `## 주장 문장`, 시각 블록 하나, 짧은 문장 하나의 차례로 쓴다.
- 주장은 판단이 든 완전한 문장이고 두 줄(약 45자)을 넘기지 않는다. 그림이 그 주장을 바로 보여 주어야 한다.
- 그림 아래 문장은 그림의 어디를 보면 되는지 알려 준다. 한 줄로 쓴다.
- 첫 장도 표지가 아니다. `# 전체 주장`과 그것을 가장 잘 보여 주는 그림 하나를 쓴다.
- 말끝은 짧게 맺는다("~한다", "~이다").

## Components
- 시각 블록은 차트, 단계, 비교, 연혁, 숫자 카드 가운데 하나. 숫자가 없으면 단계나 비교를 쓴다.
- 한 장에 담는 크기: 세로 막대는 12개에 3계열, 꺾은선은 12개에 4계열, 가로 막대·폭포·덤벨은 8줄, 100% 누적 막대는 8줄에 4계열, 히트맵은 8줄 7칸, 원·도넛은 4조각, 단계와 숫자 카드는 4개, 연혁은 3개, 비교는 두 칸에 항목 3개씩. 주장이 두 줄이어도 세로 막대, 꺾은선, 단계, 숫자 카드, 연혁은 이만큼 들어간다. 나머지는 주장을 한 줄로 쓰거나 더 적게 담는다. 넘으면 나누거나 가장 중요한 것만 남긴다.
- 차트의 제목은 주장을 되풀이하지 않고 무엇을 잰 것인지만 적는다.
- 차트로 옮길 수 없는 것(금융 차트, 한도를 넘는 차트)은 6행 5열까지의 작은 표 하나로 쓰고, 그 표를 그림으로 친다.

## Do's and Don'ts
- 한 장에 그림을 둘 넣지 않는다. 그림이 둘 필요하면 장을 나눈다.
- 항목 목록과 `###` 소제목을 쓰지 않는다. 마지막의 `## 출처` 장만 목록을 쓴다.
- 그림이 보여 주지 않는 것을 주장하지 않는다.
- 그림 문자와 느낌표를 쓰지 않는다.
