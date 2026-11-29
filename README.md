# AT · NIGHT DECK (`mydeck`)

로컬 MacBook 환경에서 동작하는 **Night Audio-Technica 스타일 듀얼 턴테이블 DJ 웹 콘솔**입니다.  
유튜브 검색/링크/재생목록과 로컬 MP3·WAV·M4A·FLAC 음원을 양쪽 데크에 올려 실시간 믹싱, BPM·카멜롯 키 동기화, AI 4-Stem 분리, 프로 AUTO DJ 전환, 320kbps MP3 믹스셋 녹음까지 브라우저에서 바로 사용할 수 있습니다.

## 주요 기능

- **듀얼 다이렉트 드라이브 턴테이블 (`AT-LP140X` 스타일)**
  - 마우스/트랙패드 플래터 스크래치, 33/45 RPM, `0.50x ~ 2.00x` 다중 범위(`±50%` · `2.0x` · `±16%`) 재생 속도 제어, `KEY` Lock(Master Tempo)
  - CUE / 핫큐 1~3 (트랙별 자동 영구 저장 · 삭제 모드 / 길게 누르기 / 우클릭 삭제), 4B/8B 자동 비트 루프
- **BPM · 카멜롯 키(Camelot Key) 정밀 분석 & 동기화**
  - 공용 멀티밴드 온셋 플럭스 BPM 분석 (`0.1 BPM` 정밀도), Goertzel 크로마 기반 카멜롯 키(`1A`–`12B`) 감지, RMS Auto-Gain 평준화
  - `A로 통일` / `평균 통일` / `B로 통일` / `BPM 고정(Master Sync Lock)`
  - `SignalsmithStretch` WASM 기반 실시간 `±6` 반음 키 시프트 및 `KEY 맞춤`
- **보컬 조절 & Apple Silicon AI 4-Stem 분리**
  - 지연 없는 실시간 Mid/Side 저역 보호 보컬 감소·제거·솔로(아카펠라)
  - Apple Silicon `demucs-mlx` (`htdemucs`) 기반 4-Stem(`보컬 · 드럼 · 베이스 · 멜로디`) 개별 믹서
- **프로 AUTO DJ & 믹서 (`AT-MX2 NIGHT`)**
  - 3-Band EQ + 채널별 사운드 프리셋 6종(`플랫` · `저음+` · `베이스+` · `보컬+` · `고음+` · `클럽`), VCF(LPF/HPF), 마스터 브릭월 세이프티 리미터(`LIMIT`)
  - 상황별 자동 전환(`스마트 자동` · `롱 블렌드` · `필터 전환` · `루프 믹스` · `에코 아웃` · `워시 아웃`) 및 `4마디 / 8마디 / 16마디` 프레이징
  - Deck A / Deck B 독립 플레이리스트, 유튜브 가수·제목 인앱 검색 & 재생목록 일괄 담기, LP 보관함 하모닉 추천
- **오디오 라우팅 & 라이브 믹스셋 녹음**
  - 단일 이어폰 L/R 분리, Chrome 멀티 출력 장치(스피커 + 이어폰 프리큐 `MON`)
  - 320kbps MP3 실시간 녹음 + 타임스탬프 트랙리스트(`.txt`) 자동 생성

## 실행 방법

### 요구 사항
- **Node.js** 18+
- **FFmpeg** (`brew install ffmpeg`) — 고속 BPM 분석, 320kbps MP3 녹음 변환, 스템 인코딩에 사용
- *(선택)* **Python 3 + `yt-dlp`** — 유튜브 검색·오디오 스트림 추출·재생목록 가져오기
- *(선택, Apple Silicon)* **`demucs-mlx`** — AI 4-Stem 정밀 분리

### 설치 및 실행
```bash
npm install
npm start
```
브라우저에서 `http://localhost:3030` 으로 접속합니다.

### 단위 테스트
```bash
node --test test/audioAnalysis.test.mjs
```
