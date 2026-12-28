---
version: alpha
name: 기본형
description: 제목과 짧은 요점. 무엇에나 무난하다
colors:
  light:
    surface: "#ffffff"
    on-surface: "#23211d"
    muted: "#6f6a60"
    line: "#dedad2"
    primary: "#2f5d8a"
    primary-soft: "#e3ecf5"
    link: "#2f6fb0"
    panel: "#ffffff"
    card: "#f7f6f3"
    table-head: "#f3f1ec"
    chart: "#2f6db5"
    grid: "#efede9"
    axis: "#a7a299"
    ok: "#2e7d4f"
    ok-soft: "#e5f2ea"
    warn: "#a2581a"
    warn-soft: "#fbeedd"
    no: "#b3261e"
    no-soft: "#fbe4e2"
  dark:
    surface: "#1d1c1a"
    on-surface: "#ecebe7"
    muted: "#a09b90"
    line: "#3a3833"
    primary: "#7fb0e0"
    primary-soft: "#24323f"
    link: "#2f6fb0"
    panel: "#262522"
    card: "#1d1c1a"
    table-head: "#262522"
    chart: "#4a8fe0"
    grid: "#3a3833"
    axis: "#6d6a62"
    ok: "#6cc08f"
    ok-soft: "#22332a"
    warn: "#e3a066"
    warn-soft: "#3a2b1d"
    no: "#f08b84"
    no-soft: "#3d2220"
typography:
  headline:
    fontFamily: system-ui
    fontSize: 1.45em
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: system-ui
    fontSize: 1em
    fontWeight: 400
    lineHeight: 1.5
rounded:
  box: 12px
spacing:
  page: 1.4em
---

## Overview
지금 쓰는 틀 그대로다. 내용의 성격을 모르거나 스타일을 고르지 않았을 때 쓴다. 이 파일의 값이 그대로 화면이 된다.

## Colors
흰 종이에 짙은 먹색 글이다. 파랑은 링크와 강조에만 쓰고, 초록·주황·빨강은 시각 블록이 좋음·주의·나쁨을 알릴 때만 쓴다.

## Typography
제목만 굵고 크다. 항목과 표의 글은 같은 크기다. 작은 소제목은 본문보다 조금 크다.

## Layout
제목 아래에 내용 한 덩어리. 첫 장은 가운데에 놓는다. 상자, 색 띠, 쪽 번호가 없다.

## Voice & Content Strategy
- 첫 장은 `# 제목`과 한 줄. 나머지 장은 `## 그 장의 요점`.
- 한 장에는 짧은 항목, 작은 표, 시각 블록 가운데 하나만 넣는다.

## Components
- **항목:** 짧게 6개까지.
- **표:** 8행 5열까지.
- **시각 블록:** 차트, 숫자 카드, 단계, 비교, 연혁 가운데 하나.

## Do's and Don'ts
- 한 장에 두 가지 내용을 넣지 않는다.
- 마지막은 `## 출처` 장이다.
