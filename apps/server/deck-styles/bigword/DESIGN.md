---
version: alpha
name: 큰 글자 한마디형
description: 한 장에 한마디만. 장이 많고 빨리 넘어간다
colors:
  light:
    surface: "#16325c"
    on-surface: "#ffffff"
    muted: "#c3d0e6"
    line: "#33507d"
    primary: "#ffd166"
    primary-soft: "#24457a"
    link: "#ffd166"
    panel: "#16325c"
    card: "#16325c"
    table-head: "#16325c"
    chart: "#c9a24a"
    grid: "#33507d"
    axis: "#c3d0e6"
    ok: "#9be3b4"
    ok-soft: "#24457a"
    warn: "#ffd166"
    warn-soft: "#24457a"
    no: "#ffb0a8"
    no-soft: "#24457a"
  dark:
    surface: "#0c1a30"
    on-surface: "#f2f5fa"
    muted: "#a9b8d0"
    line: "#2a3f61"
    primary: "#ffd166"
    primary-soft: "#1a2f52"
    link: "#ffd166"
    panel: "#0c1a30"
    card: "#0c1a30"
    table-head: "#0c1a30"
    chart: "#c9a24a"
    grid: "#2a3f61"
    axis: "#a9b8d0"
    ok: "#9be3b4"
    ok-soft: "#1a2f52"
    warn: "#ffd166"
    warn-soft: "#1a2f52"
    no: "#ffb0a8"
    no-soft: "#1a2f52"
typography:
  headline:
    fontFamily: system-ui
    fontSize: 3.6em
    fontWeight: 800
    lineHeight: 1.18
  body:
    fontFamily: system-ui
    fontSize: 1.1em
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: system-ui
    fontSize: 0.8em
    fontWeight: 600
    lineHeight: 1.4
rounded:
  box: 0px
spacing:
  page: 1.5em
---

## Overview
말로 끌고 가는 짧은 발표. 소개, 제안, 행사, 수업의 여는 말에 어울린다. 자료만 읽어서는 내용을 다 알 수 없다.

## Colors
짙은 바탕에 흰 글씨. 가장 중요한 낱말 하나만 노랑이다. 밝은 화면과 PDF에서도 바탕은 짙다.

## Typography
한마디가 화면의 가운데를 채운다. 작은 글씨는 한 줄까지.

## Layout
가운데에 한마디, 왼쪽 아래에 쪽 번호. 상자와 선이 없다.

## Voice & Content Strategy
- 각 장은 `## 한마디`뿐이다. 14자 안팎이고 길어도 두 줄(약 24자)이다. 줄은 화면에 맞춰 저절로 바뀐다.
- 문장 하나를 여러 장으로 쪼갠다. 장수의 지시가 없으면 15~25장이고, 있으면 그 장수에 맞춰 가장 중요한 말만 남긴다.
- 첫 장은 `# 제목`이고 같은 길이를 지킨다.

## Components
- **강조 낱말:** 중요한 낱말 하나를 `**굵게**` 쓰면 색이 붙는다. 장마다 하나까지.
- **받치는 글:** 필요하면 한마디 아래 짧은 한 줄(25자까지).
- **숫자:** 한 장에 하나만 크게 쓴다. 숫자도 한마디다(예: `## **70%**`).

## Do's and Don'ts
- 표, 차트, 항목 목록을 쓰지 않는다. 원본의 차트와 표는 가장 중요한 숫자 하나의 한마디로 바꾼다. 금융 차트, 봉 차트(어디서 가져온 자료든), 한도를 넘는 차트는 처음 값, 마지막 값, 가장 중요한 값을 한 장에 하나씩 여러 장의 한마디로 나눈다. 마지막의 `## 출처` 장만 목록을 쓴다.
- 뺀 내용과 근거는 답변에 적는다.
- 나눠 주고 읽게 할 자료에는 맞지 않는다. 사용자가 그런 자료를 부탁했으면 만든 뒤 답변에 그렇다고 알린다.
- 그림 문자와 느낌표를 쓰지 않는다.
