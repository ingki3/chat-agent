---
version: alpha
name: 결론 먼저 보고서형
description: 맨 위의 굵은 결론 한 문장을 표와 근거가 받친다
colors:
  light:
    surface: "#ffffff"
    on-surface: "#17212b"
    muted: "#5c6978"
    line: "#d7dee7"
    primary: "#1d5d8f"
    primary-soft: "#e3eef7"
    link: "#1d5d8f"
    panel: "#ffffff"
    card: "#ffffff"
    table-head: "#ffffff"
    chart: "#1d5d8f"
    grid: "#d7dee7"
    axis: "#5c6978"
    topic-1: "#1d5d8f"
    topic-2: "#2f7a5a"
    topic-3: "#6b4fa0"
    ok: "#2f7a4a"
    ok-soft: "#e6f4ea"
    warn: "#8a5a00"
    warn-soft: "#fff4d6"
    no: "#b42318"
    no-soft: "#fbe9e7"
  dark:
    surface: "#161e27"
    on-surface: "#e6ebf1"
    muted: "#9aa7b5"
    line: "#2a3542"
    primary: "#7fb3dc"
    primary-soft: "#1b2a3a"
    link: "#7fb3dc"
    panel: "#161e27"
    card: "#161e27"
    table-head: "#161e27"
    chart: "#7fb3dc"
    grid: "#2a3542"
    axis: "#9aa7b5"
    topic-1: "#7fb3dc"
    topic-2: "#7cc6a4"
    topic-3: "#b9a3e3"
    ok: "#8fd4a8"
    ok-soft: "#163522"
    warn: "#ffd36b"
    warn-soft: "#3a2e12"
    no: "#ff8a80"
    no-soft: "#3a1a18"
typography:
  headline:
    fontFamily: system-ui
    fontSize: 1.3em
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: system-ui
    fontSize: 0.72em
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: system-ui
    fontSize: 0.58em
    fontWeight: 600
    lineHeight: 1.4
rounded:
  box: 8px
spacing:
  page: 1.6em
---

## Overview
발표자 없이 읽어도 결정할 수 있는 보고서. 여러 안을 견주거나, 되는지 안 되는지를 답하거나, 결재를 받을 때 쓴다. 차분하고 촘촘하며 장식이 없다.

## Colors
종이는 희고 글은 짙은 남빛 검정이다. 위의 색 띠는 다루는 주제를 나타낸다(`topic-1`부터 차례로). 판정은 초록(가능), 노랑(조건부), 빨강(불가) 세 가지뿐이고 늘 기호와 함께 쓴다.

## Typography
결론 문장만 크고 굵다. 작은 제목은 회색이다. 본문은 다른 스타일보다 작고 촘촘하다. 휴대폰에서는 읽을 크기로 키운다.

## Layout
맨 위 색 띠, 쪽 번호와 작은 제목, 결론 문장, 본문 차례다. 본문은 한 단이나 두 단이고 상자 대신 가는 가로줄로 나눈다.

## Voice & Content Strategy
- 첫 장도 표지가 아니라 전체의 결론이다. `# 전체 결론 문장`과 근거 세 줄까지.
- 각 장은 세 부분으로 쓴다. 맨 위에 작은 제목 한 줄(주제 이름. 예: `야간 개방 비교`), 다음 줄에 `## 결론 문장`, 그 아래 근거.
- 결론은 주제 이름이 아니라 판단이 든 완전한 문장이다. 두 줄(약 45자)을 넘기지 않고, 근거에 숫자가 있으면 가장 중요한 하나를 넣는다.
- 같은 주제를 다루는 장은 작은 제목을 똑같이 쓴다. 서버가 같은 제목에 같은 색 띠를 준다.
- 말끝은 짧게 맺는다("~한다", "~이다"). 인사말과 "살펴보겠습니다" 같은 말은 쓰지 않는다.

## Components
- **두 단:** `###` 소제목을 두 개 쓰면 두 단이 된다. 왼쪽은 견줌이나 흐름, 오른쪽은 까닭.
- **비교 표:** 첫 칸은 대상, 마지막 칸은 판정. 6행 5열까지.
- **판정:** 표의 칸, 항목, 결론 문장의 맨 앞에 `✓ `(가능), `△ `(조건부), `✕ `(불가)를 쓰면 색이 붙는다. 기호 뒤에 판정을 글로도 적는다.
- **근거 목록:** 한 항목은 굵은 한마디와 짧은 설명 한 줄. 네 개까지.
- **흐름:** ` ```steps ` 블록이 가로로 이어진 상자로 보인다. 다섯 단계까지.
- **질문과 답:** `### 질문?` 아래 첫 줄이 답, 그 아래 항목은 근거. 한 장에 세 쌍까지.

## Do's and Don'ts
- 결론을 받치지 않는 내용은 빼거나 다른 장으로 옮긴다.
- 판정 색을 강조나 장식으로 쓰지 않는다.
- 근거가 없는 판정을 만들지 않는다. 모르면 "확인 필요"라고 쓴다.
- 그림 문자와 느낌표를 쓰지 않는다.
- 마지막의 `## 출처` 장은 결론 문장과 작은 제목 없이 목록만 쓴다.
