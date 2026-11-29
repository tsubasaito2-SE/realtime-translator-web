"""静的版リアルタイム翻訳のブラウザーE2E。実APIは呼ばない。"""

from __future__ import annotations

import json
import subprocess
import sys
import time
import wave
from pathlib import Path

from playwright.sync_api import BrowserType, Page, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "e2e" / "out"
PORT = 8765
BASE = f"http://127.0.0.1:{PORT}"
WAV = ROOT / "e2e" / "fixtures" / "silence.wav"
OPENAI_KEY = "sk-test-openai-ABCD"
DEEPGRAM_KEY = "dg-test-1234"
BAD_OPENAI = "sk-rejected-WXYZ"
BAD_DEEPGRAM = "dg-rejected-9876"


def ensure_wav() -> None:
    WAV.parent.mkdir(parents=True, exist_ok=True)
    if WAV.exists():
        return
    with wave.open(str(WAV), "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(16000)
        output.writeframes(b"\0\0" * 16000)


class Results:
    def __init__(self, browser: str) -> None:
        self.browser = browser
        self.passed = 0
        self.failed = 0
        self.names: list[str] = []

    def check(self, name: str, condition: bool, detail: str = "") -> None:
        self.names.append(name)
        if condition:
            self.passed += 1
            print(f"PASS {self.browser}: {name}")
        else:
            self.failed += 1
            print(f"FAIL {self.browser}: {name} — {detail}")


def openai_route_factory(stats: dict):
    def openai_route(route) -> None:
        handle_openai_route(route, stats)

    return openai_route


def handle_openai_route(route, stats: dict) -> None:
    cors = {
        "Access-Control-Allow-Origin": BASE,
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Expose-Headers": "retry-after",
    }
    if route.request.method == "OPTIONS":
        route.fulfill(status=204, headers=cors)
        return
    authorization = route.request.headers.get("authorization", "")
    if BAD_OPENAI in authorization:
        route.fulfill(status=401, headers=cors, content_type="application/json", body='{"error":{"message":"invalid"}}')
        return
    if route.request.url.endswith("/models"):
        route.fulfill(status=200, headers=cors, content_type="application/json", body='{"object":"list","data":[]}')
        return
    body = route.request.post_data or ""
    stats["openai_total"] = stats.get("openai_total", 0) + 1
    try:
        request_json = json.loads(body)
        stats.setdefault("reasoning", []).append(
            (request_json.get("model"), request_json.get("reasoning", {}).get("effort"))
        )
    except json.JSONDecodeError:
        request_json = {}
    # 会話コンテキストではなく今回の入力にあるテスト語だけを判定する。
    try:
        current_input = json.loads(body).get("input", "").split("## 今回の発話")[-1]
    except json.JSONDecodeError:
        current_input = body
    triggers = {
        "quota": current_input.rfind("quota-trigger"),
        "hard_limit": current_input.rfind("hard-limit-trigger"),
        "credit": current_input.rfind("credit-trigger"),
        "rate": current_input.rfind("rate-trigger"),
        "model": current_input.rfind("model-trigger"),
    }
    scenario = max(triggers, key=triggers.get)
    if triggers[scenario] < 0:
        scenario = "none"
    if scenario == "quota":
        stats["quota_requests"] = stats.get("quota_requests", 0) + 1
        route.fulfill(
            status=429,
            headers=cors,
            content_type="application/json",
            body='{"error":{"message":"quota","code":"insufficient_quota","type":"insufficient_quota"}}',
        )
        return
    if scenario == "hard_limit":
        stats["hard_limit_requests"] = stats.get("hard_limit_requests", 0) + 1
        route.fulfill(
            status=429,
            headers=cors,
            content_type="application/json",
            body=(
                '{"error":{"message":"billing hard limit reached",'
                '"code":"billing_hard_limit_reached","type":"invalid_request_error"}}'
            ),
        )
        return
    if scenario == "credit":
        stats["credit_requests"] = stats.get("credit_requests", 0) + 1
        route.fulfill(
            status=429,
            headers=cors,
            content_type="application/json",
            body=(
                '{"error":{"message":"Your organization has no prepaid credits remaining",'
                '"code":"credit_balance_exhausted","type":"invalid_request_error"}}'
            ),
        )
        return
    if scenario == "rate":
        stats["rate_requests"] = stats.get("rate_requests", 0) + 1
        if stats["rate_requests"] <= 2:
            route.fulfill(
                status=429,
                headers={**cors, "retry-after": "0.5"},
                content_type="application/json",
                body='{"error":{"message":"rate","code":"rate_limit_exceeded","type":"rate_limit_exceeded"}}',
            )
            return
    if scenario == "model":
        stats["model_requests"] = stats.get("model_requests", 0) + 1
        route.fulfill(
            status=404,
            headers=cors,
            content_type="application/json",
            body='{"error":{"message":"missing","code":"model_not_found","type":"invalid_request_error"}}',
        )
        return
    try:
        is_batch = request_json.get("text", {}).get("format", {}).get("name") == "translation_batch"
    except json.JSONDecodeError:
        is_batch = False
    if is_batch:
        stats["batch_requests"] = stats.get("batch_requests", 0) + 1
    translated = (
        {
            "items": [
                {
                    "id": index,
                    "lang": "en",
                    "corrected": f"Corrected batch {index}.",
                    "translation": f"一括翻訳 {index}。",
                    "confidence": 0.93,
                }
                for index in range(3)
            ]
        }
        if is_batch
        else {
            "lang": "en",
            "corrected": "Corrected hello.",
            "translation": "修正後のこんにちは。",
            "confidence": 0.93,
        }
    )
    response = {
        "id": "resp_test",
        "object": "response",
        "status": "completed",
        "output": [
            {
                "type": "message",
                "id": "message_test",
                "status": "completed",
                "role": "assistant",
                "content": [
                    {
                        "type": "output_text",
                        "text": json.dumps(translated, ensure_ascii=False),
                        "annotations": [],
                    }
                ],
            }
        ],
    }
    route.fulfill(status=200, headers=cors, content_type="application/json", body=json.dumps(response, ensure_ascii=False))


def deepgram_handler_factory(stats: dict):
    def handler(socket) -> None:
        stats["connections"] += 1
        sent = False
        audio_connection = 0

        def on_message(message) -> None:
            nonlocal sent, audio_connection
            is_audio = isinstance(message, bytes)
            is_keepalive = isinstance(message, str) and "KeepAlive" in message
            if (is_audio or is_keepalive) and not sent:
                sent = True
                stats["audio_connections"] += 1
                audio_connection = stats["audio_connections"]
                stats["audio_messages"] += 1
                if stats.get("empty_mode"):
                    socket.send(
                        json.dumps(
                            {
                                "type": "Results",
                                "is_final": False,
                                "channel": {"alternatives": [{"transcript": "", "words": []}]},
                            }
                        )
                    )
                    return
                if audio_connection == 2:
                    send_initial_results(socket)
                    send_reconnect_result(socket)
                else:
                    if audio_connection == 1:
                        # interim のみ受信した状態で切断し、未確定PCMの再送を検証する。
                        send_interim_result(socket)
                        socket.close(code=1011, reason="mock disconnect")
                    else:
                        send_initial_results(socket)
            if isinstance(message, str) and "CloseStream" in message:
                if not stats.get("empty_mode"):
                    send_stop_flush(socket)
                socket.close()

        socket.on_message(on_message)

    return handler


def send_interim_result(socket) -> None:
    socket.send(
        json.dumps(
            {
                "type": "Results",
                "is_final": False,
                "channel": {
                    "alternatives": [
                        {"transcript": "Hel", "words": [{"word": "Hel", "start": 0, "end": 0.2, "language": "en"}]}
                    ]
                },
            }
        )
    )


def send_initial_results(socket) -> None:
    send_interim_result(socket)
    socket.send(
        json.dumps(
            {
                "type": "Results",
                "is_final": True,
                "speech_final": True,
                "start": 0,
                "duration": 1,
                "channel": {
                    "alternatives": [
                        {
                            "transcript": "Hullo.",
                            "words": [
                                {
                                    "word": "Hullo.",
                                    "punctuated_word": "Hullo.",
                                    "start": 0,
                                    "end": 1,
                                    "confidence": 0.55,
                                    "language": "en",
                                }
                            ],
                        }
                    ]
                },
            }
        )
    )


def send_reconnect_result(socket) -> None:
    socket.send(
        json.dumps(
            {
                "type": "Results",
                "is_final": True,
                "speech_final": True,
                "start": 1,
                "duration": 1,
                "channel": {
                    "alternatives": [
                        {
                            "transcript": "Second.",
                            "words": [
                                {
                                    "word": "Second.",
                                    "punctuated_word": "Second.",
                                    "start": 1,
                                    "end": 2,
                                    "confidence": 0.99,
                                    "language": "en",
                                }
                            ],
                        }
                    ]
                },
            }
        )
    )


def send_stop_flush(socket) -> None:
    socket.send(
        json.dumps(
            {
                "type": "Results",
                "is_final": True,
                "speech_final": True,
                "start": 4,
                "duration": 0.5,
                "channel": {
                    "alternatives": [
                        {
                            "transcript": "Last words",
                            "words": [
                                {
                                    "word": "Last words",
                                    "start": 4,
                                    "end": 4.5,
                                    "confidence": 0.99,
                                    "language": "en",
                                }
                            ],
                        }
                    ]
                },
            }
        )
    )
    socket.send('{"type":"UtteranceEnd","last_word_end":4.5}')


def install_rejected_deepgram_mock(page: Page) -> None:
    page.add_init_script(f"window.__rejectedDeepgramKeys = [{json.dumps(BAD_DEEPGRAM)}]")
    page.add_init_script(
        f"""
        (() => {{
          const NativeWebSocket = window.WebSocket;
          window.WebSocket = function(url, protocols) {{
            if (Array.isArray(protocols) && protocols.includes({json.dumps(BAD_DEEPGRAM)})) {{
              const fake = new EventTarget();
              fake.readyState = 3;
              fake.close = () => {{}};
              fake.send = () => {{}};
              setTimeout(() => fake.dispatchEvent(new Event('error')), 0);
              Object.defineProperties(fake, {{
                onerror: {{ set(fn) {{ fake.addEventListener('error', fn); }} }},
                onopen: {{ set(fn) {{ fake.addEventListener('open', fn); }} }},
              }});
              return fake;
            }}
            return new NativeWebSocket(url, protocols);
          }};
          window.WebSocket.OPEN = NativeWebSocket.OPEN;
        }})();
        """
    )


def save_keys(page: Page, results: Results) -> None:
    page.locator("#btnSettings").click()
    page.locator("#optOpenAI").fill(BAD_OPENAI)
    page.locator("#saveOpenAI").click()
    page.locator("#openaiMsg").get_by_text("正しくありません").wait_for()
    results.check("OpenAIの拒否キーを保存しない", page.locator("#optOpenAI").input_value() == BAD_OPENAI)

    page.locator("#optOpenAI").fill(OPENAI_KEY)
    page.locator("#saveOpenAI").click()
    page.locator("#openaiMsg").get_by_text("保存しました").wait_for()
    results.check("OpenAIキーを保存して末尾だけ表示", page.locator("#optOpenAI").input_value().endswith("ABCD"))

    page.locator("#optDeepgram").fill(BAD_DEEPGRAM)
    page.locator("#saveDeepgram").click()
    page.locator("#deepgramMsg").get_by_text("受け付けませんでした").wait_for()
    results.check("Deepgramの拒否キーを保存しない", page.locator("#optDeepgram").input_value() == BAD_DEEPGRAM)

    page.locator("#optDeepgram").fill(DEEPGRAM_KEY)
    page.locator("#saveDeepgram").click()
    page.locator("#deepgramMsg").get_by_text("保存しました").wait_for()
    results.check("Deepgramキーを保存して末尾だけ表示", page.locator("#optDeepgram").input_value().endswith("1234"))
    page.locator("#optGainMode").select_option("manual")
    page.locator("#optGainDb").fill("24")
    sensitivity = page.evaluate("JSON.parse(localStorage.getItem('rt.settings'))")
    results.check(
        "手動マイク感度を保存",
        sensitivity["gainMode"] == "manual" and sensitivity["gainDb"] == 24,
        str(sensitivity),
    )
    page.locator("#optGainMode").select_option("auto")
    results.check(
        "自動マイク感度を保存",
        page.evaluate("JSON.parse(localStorage.getItem('rt.settings')).gainMode") == "auto",
    )
    page.locator('#dlgSettings button[value="close"]').click()


def check_layout(page: Page, results: Results, mobile: bool) -> None:
    no_overflow = page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    results.check("横スクロールがない", no_overflow)
    start = page.locator("#btnStart").bounding_box()
    results.check("開始ボタンへ到達できる", bool(start and start["height"] >= 56), str(start))
    if mobile:
        results.check("iPhoneでは上下ペインを表示", page.locator('.pane[data-col="ja"]').is_visible())
        results.check("iPhoneでは左右行を非表示", not page.locator("#rows").is_visible())
        results.check("iPhoneではPC音声選択を隠す", not page.locator('[data-source="pc"]').is_visible())
        results.check("iPhoneでは両方選択を隠す", not page.locator('[data-source="both"]').is_visible())
    else:
        rows_display = page.locator("#rows").evaluate("e => getComputedStyle(e).display")
        results.check("デスクトップでは左右行を表示", rows_display != "none", rows_display)
        results.check("デスクトップでは上下ペインを非表示", not page.locator('.pane[data-col="ja"]').is_visible())


def check_resampler(page: Page, results: Results) -> None:
    measurements = page.evaluate(
        """async () => {
          const { StreamingResampler } = await import('./resampler.js');
          const inspect = (rate) => {
            const converter = new StreamingResampler(rate);
            const output = [];
            for (let offset = 0; offset < rate; offset += 128) {
              const size = Math.min(128, rate - offset);
              const input = new Float32Array(size);
              for (let index = 0; index < size; index += 1) {
                input[index] = 0.5 * Math.sin(2 * Math.PI * 1000 * (offset + index) / rate);
              }
              output.push(...converter.process(input));
            }
            const stable = output.slice(1600);
            let crossings = 0;
            for (let index = 1; index < stable.length; index += 1) {
              if (stable[index - 1] <= 0 && stable[index] > 0) crossings += 1;
            }
            const frequency = crossings / (stable.length / 16000);
            const peak = Math.max(...stable.map(Math.abs));
            return { rate, count: output.length, frequency, peak };
          };
          return [inspect(44100), inspect(48000)];
        }"""
    )
    for measurement in measurements:
        valid = (
            15995 <= measurement["count"] <= 16005
            and 990 <= measurement["frequency"] <= 1010
            and 0.40 <= measurement["peak"] <= 0.55
        )
        results.check(
            f'{measurement["rate"]} Hzから16 kHzへ正しく変換',
            valid,
            json.dumps(measurement),
        )
    gain = page.evaluate(
        """async () => {
          const { SpeechGainProcessor } = await import('./resampler.js');
          const run = (amplitude, mode = 'auto', gainDb = 0) => {
            const processor = new SpeechGainProcessor({ mode, gainDb });
            const output = [];
            for (let index = 0; index < 32000; index += 1) {
              const speech = Math.sin(2 * Math.PI * 220 * index / 16000)
                * (0.72 + 0.28 * Math.sin(2 * Math.PI * 3 * index / 16000));
              output.push(processor.process(amplitude * speech));
            }
            const stable = output.slice(16000);
            const rms = Math.sqrt(stable.reduce((sum, value) => sum + value * value, 0) / stable.length);
            return { rms, dbfs: 20 * Math.log10(Math.max(rms, 1e-12)), peak: Math.max(...stable.map(Math.abs)) };
          };
          return {
            quiet: run(Math.SQRT2 * 10 ** (-45 / 20)),
            loud: run(1),
            silence: run(0)
          };
        }"""
    )
    results.check(
        "Worklet AGCが小音量を約-20 dBFSへ補正",
        -23 <= gain["quiet"]["dbfs"] <= -17,
        json.dumps(gain["quiet"]),
    )
    results.check(
        "Worklet limiterがクリップを防ぐ",
        gain["loud"]["peak"] <= 1,
        json.dumps(gain["loud"]),
    )
    results.check(
        "Worklet noise gateが無音を増幅しない",
        gain["silence"]["peak"] == 0,
        json.dumps(gain["silence"]),
    )


def mobile_geometry(page: Page) -> dict:
    return page.evaluate(
        """() => {
          const visible = (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
          };
          const elements = [...document.querySelectorAll(
            '.pane-head > span, .pane-head button, #empty p, .langbar button, #dstName, #btnStart'
          )].filter(visible);
          const overlaps = [];
          for (let left = 0; left < elements.length; left += 1) {
            for (let right = left + 1; right < elements.length; right += 1) {
              const a = elements[left].getBoundingClientRect();
              const b = elements[right].getBoundingClientRect();
              const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (width > 1 && height > 1) {
                overlaps.push(`${elements[left].textContent.trim()} / ${elements[right].textContent.trim()}`);
              }
            }
          }
          const panes = [...document.querySelectorAll('.pane')].map((element) => element.getBoundingClientRect().height);
          const sourceGroup = document.querySelector('.selectors');
          const start = document.querySelector('#btnStart').getBoundingClientRect();
          return {
            overlaps,
            panes,
            sourceHidden: !visible(sourceGroup),
            startVisible: start.top >= 0 && start.bottom <= innerHeight,
            noOverflow: document.documentElement.scrollWidth <= innerWidth,
          };
        }"""
    )


def install_text_stress(page: Page, zoom: int, orientation: str) -> None:
    safe = {"top": 47, "right": 0, "bottom": 34, "left": 0}
    if orientation == "landscape":
        safe = {"top": 0, "right": 47, "bottom": 21, "left": 47}
    page.evaluate(
        """({ zoom, safe }) => {
          document.documentElement.style.setProperty('--safe-top', `${safe.top}px`);
          document.documentElement.style.setProperty('--safe-right', `${safe.right}px`);
          document.documentElement.style.setProperty('--safe-bottom', `${safe.bottom}px`);
          document.documentElement.style.setProperty('--safe-left', `${safe.left}px`);
          const style = document.createElement('style');
          style.id = 'text-stress';
          style.textContent = `
            html {
              -webkit-text-size-adjust: ${zoom}% !important;
              font-size: ${zoom}% !important;
            }
            * {
              font-family: "MS Gothic", "Yu Gothic", monospace !important;
              letter-spacing: .05em;
            }
          `;
          document.head.append(style);
        }""",
        {"zoom": zoom, "safe": safe},
    )


def text_layout_audit(page: Page, scope_selector: str = "body") -> dict:
    return page.evaluate(
        """scopeSelector => {
          const scope = document.querySelector(scopeSelector);
          const rootStyle = getComputedStyle(document.documentElement);
          const safe = {
            top: parseFloat(rootStyle.getPropertyValue('--safe-top')) || 0,
            right: parseFloat(rootStyle.getPropertyValue('--safe-right')) || 0,
            bottom: parseFloat(rootStyle.getPropertyValue('--safe-bottom')) || 0,
            left: parseFloat(rootStyle.getPropertyValue('--safe-left')) || 0
          };
          const viewport = {
            left: safe.left,
            top: safe.top,
            right: visualViewport.width - safe.right,
            bottom: visualViewport.height - safe.bottom
          };
          const shown = (element) => {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden'
              && !element.hidden && rect.width > 0 && rect.height > 0;
          };
          const scrollSelector = '.scroller, .sheet-body, textarea, select, #viewerBody';
          const overflow = [];
          const elements = [scope, ...scope.querySelectorAll('*')];
          for (const element of elements) {
            if (!shown(element) || element.closest('dialog:not([open])')) continue;
            const directText = [...element.childNodes]
              .some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
            if (!directText || element.matches(scrollSelector)) continue;
            if (element.scrollWidth > element.clientWidth + 1
                || element.scrollHeight > element.clientHeight + 1) {
              overflow.push(
                `${element.tagName.toLowerCase()}#${element.id}.${element.className}`
                + `[${element.clientWidth}/${element.scrollWidth},${element.clientHeight}/${element.scrollHeight}]`
                + `:${element.textContent.trim().slice(0, 24)}`
              );
            }
          }
          const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
          const texts = [];
          while (walker.nextNode()) {
            const node = walker.currentNode;
            if (!node.textContent.trim()) continue;
            const parent = node.parentElement;
            if (!parent || !shown(parent) || parent.closest('dialog:not([open])')) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            const parentRect = parent.getBoundingClientRect();
            const scrollParent = parent.closest(scrollSelector);
            const scrollRect = scrollParent?.getBoundingClientRect();
            for (const rect of range.getClientRects()) {
              if (rect.width < 0.5 || rect.height < 0.5) continue;
              if (scrollRect && (rect.top < scrollRect.top || rect.bottom > scrollRect.bottom)) continue;
              if (rect.bottom <= viewport.top || rect.top >= viewport.bottom
                  || rect.right <= viewport.left || rect.left >= viewport.right) continue;
              const label = node.textContent.trim().slice(0, 30);
              texts.push({
                label,
                parent,
                rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
                parentRect: {
                  left: parentRect.left,
                  top: parentRect.top,
                  right: parentRect.right,
                  bottom: parentRect.bottom
                }
              });
            }
          }
          const outside = [];
          for (const text of texts) {
            const rect = text.rect;
            const parent = text.parentRect;
            if (rect.left < parent.left - 1 || rect.right > parent.right + 1
                || rect.top < parent.top - 1 || rect.bottom > parent.bottom + 1) {
              outside.push(`${text.label} -> parent`);
            }
            if (rect.left < viewport.left - 1 || rect.right > viewport.right + 1
                || rect.top < viewport.top - 1 || rect.bottom > viewport.bottom + 1) {
              outside.push(`${text.label} -> viewport`);
            }
          }
          const overlaps = [];
          for (let left = 0; left < texts.length; left += 1) {
            for (let right = left + 1; right < texts.length; right += 1) {
              const first = texts[left];
              const second = texts[right];
              if (first.parent === second.parent) continue;
              if (first.parent.contains(second.parent) || second.parent.contains(first.parent)) continue;
              const width = Math.min(first.rect.right, second.rect.right)
                - Math.max(first.rect.left, second.rect.left);
              const height = Math.min(first.rect.bottom, second.rect.bottom)
                - Math.max(first.rect.top, second.rect.top);
              if (width > 1 && height > 1) {
                overlaps.push(`${first.label} / ${second.label}`);
              }
            }
          }
          return {
            overflow: [...new Set(overflow)].slice(0, 12),
            outside: [...new Set(outside)].slice(0, 12),
            overlaps: [...new Set(overlaps)].slice(0, 12)
          };
        }""",
        scope_selector,
    )


def add_long_mobile_rows(page: Page) -> None:
    page.evaluate(
        """() => {
          document.querySelectorAll('#empty, #emptyWide').forEach((element) => { element.hidden = true; });
          const values = [
            'これは非常に長い日本語の認識結果で、幅の広い文字設定でも枠からはみ出さずに折り返される必要があります。',
            'Supercalifragilisticexpialidocious/https://example.invalid/a/very/long/path/without/spaces',
            '日本語English混在テキスト0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZを連続して表示します。'
          ];
          for (const id of ['paneJa', 'paneEn']) {
            const pane = document.querySelector(`#${id}`);
            pane.innerHTML = values.map((value) => `<div class="block text">${value}</div>`).join('');
          }
        }"""
    )


def check_text_stress_matrix(page: Page, results: Results) -> None:
    devices = {
        "iphone-se": ((375, 667), (667, 375)),
        "iphone-13": ((390, 844), (844, 390)),
        "iphone-15-pro-max": ((430, 932), (932, 430)),
    }
    for device, orientations in devices.items():
        for orientation, (width, height) in zip(("portrait", "landscape"), orientations):
            for theme in ("light", "dark"):
                for zoom in (100, 130, 160):
                    page.set_viewport_size({"width": width, "height": height})
                    page.evaluate(
                        """theme => {
                          const settings = JSON.parse(localStorage.getItem('rt.settings') || '{}');
                          settings.theme = theme;
                          localStorage.setItem('rt.settings', JSON.stringify(settings));
                        }""",
                        theme,
                    )
                    page.reload()
                    page.locator("#status").get_by_text("待機中").wait_for()
                    install_text_stress(page, zoom, orientation)
                    label = f"{device} {orientation} {theme} {zoom}%"

                    audits = [("通常画面", text_layout_audit(page))]
                    page.locator("#btnSettings").click()
                    audits.append(("設定", text_layout_audit(page, "#dlgSettings")))
                    page.locator('#dlgSettings button[value="close"]').click()
                    page.locator("#btnHistory").click()
                    audits.append(("履歴", text_layout_audit(page, "#dlgHistory")))
                    page.locator('#dlgHistory [data-close]').click()
                    add_long_mobile_rows(page)
                    audits.append(("長文行", text_layout_audit(page)))

                    for state_name, audit in audits:
                        valid = not audit["overflow"] and not audit["outside"] and not audit["overlaps"]
                        results.check(
                            f"{label}: {state_name}の文字が枠内",
                            valid,
                            json.dumps(audit, ensure_ascii=False),
                        )

                    if device == "iphone-se" and orientation == "landscape" and zoom == 160:
                        screenshot = OUT / f"stress-se-landscape-160-{theme}.png"
                        page.screenshot(path=str(screenshot), full_page=True)


def check_mobile_matrix(page: Page, results: Results) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    devices = {
        "iphone-se": ((375, 667), (667, 375)),
        "iphone-13": ((390, 844), (844, 390)),
        "iphone-15-pro-max": ((430, 932), (932, 430)),
    }
    for device, orientations in devices.items():
        for orientation, (width, height) in zip(("portrait", "landscape"), orientations):
            page.set_viewport_size({"width": width, "height": height})
            for theme in ("light", "dark"):
                page.evaluate(
                    """theme => {
                      const settings = JSON.parse(localStorage.getItem('rt.settings') || '{}');
                      settings.theme = theme;
                      localStorage.setItem('rt.settings', JSON.stringify(settings));
                    }""",
                    theme,
                )
                page.reload()
                page.locator("#status").get_by_text("待機中").wait_for()
                geometry = mobile_geometry(page)
                label = f"{device} {orientation} {theme}"
                results.check(f"{label}: テキストが重ならない", not geometry["overlaps"], str(geometry["overlaps"]))
                results.check(
                    f"{label}: 各ペインが画面の25%以上",
                    all(height_value >= page.viewport_size["height"] * 0.25 for height_value in geometry["panes"]),
                    str(geometry["panes"]),
                )
                results.check(f"{label}: 空の音声選択枠がない", geometry["sourceHidden"])
                results.check(f"{label}: 開始ボタンがスクロールなしで見える", geometry["startVisible"])
                results.check(f"{label}: 横スクロールがない", geometry["noOverflow"])
                screenshot = OUT / f"{device}-{orientation}-{theme}.png"
                page.screenshot(path=str(screenshot), full_page=True)


def check_ios_visual_viewport(page: Page, results: Results) -> None:
    page.set_viewport_size({"width": 390, "height": 690})
    page.reload()
    page.locator("#status").get_by_text("待機中").wait_for()
    page.evaluate(
        """() => {
          document.documentElement.style.setProperty('--safe-top', '47px');
          document.documentElement.style.setProperty('--safe-right', '8px');
          document.documentElement.style.setProperty('--safe-bottom', '34px');
          document.documentElement.style.setProperty('--safe-left', '8px');
        }"""
    )
    geometry = page.evaluate(
        """() => {
          const start = document.querySelector('#btnStart').getBoundingClientRect();
          const safeBottom = parseFloat(getComputedStyle(document.documentElement)
            .getPropertyValue('--safe-bottom'));
          return {
            top: start.top,
            bottom: start.bottom,
            visualBottom: visualViewport.height - safeBottom,
            bodyHeight: document.body.getBoundingClientRect().height,
            visualHeight: visualViewport.height
          };
        }"""
    )
    results.check(
        "動的ツールバー時も開始ボタンがsafe areaより上",
        geometry["top"] >= 0 and geometry["bottom"] <= geometry["visualBottom"] + 1,
        json.dumps(geometry),
    )
    page.locator("#btnSettings").click()
    font_size = page.locator("#optOpenAI").evaluate("e => parseFloat(getComputedStyle(e).fontSize)")
    before = page.evaluate("({width: innerWidth, scale: visualViewport.scale})")
    page.locator("#optOpenAI").focus()
    after = page.evaluate("({width: innerWidth, scale: visualViewport.scale})")
    results.check("キー入力は16px以上", font_size >= 16, str(font_size))
    results.check("キー入力フォーカスでページ倍率が変わらない", before == after, f"{before} -> {after}")
    close_visible = page.locator('#dlgSettings button[value="close"]').is_visible()
    results.check("設定ダイアログの閉じるボタンへ到達できる", close_visible)
    page.locator('#dlgSettings button[value="close"]').click()
    screenshot = OUT / "iphone-13-toolbar-safe-area.png"
    page.screenshot(path=str(screenshot), full_page=True)


def check_missing_key_banners(page: Page, results: Results) -> None:
    page.evaluate("localStorage.removeItem('rt.deepgram'); localStorage.removeItem('rt.openai')")
    page.reload()
    page.locator("#btnStart").click()
    results.check("Deepgramキーなしで設定バナー", "Deepgram" in page.locator("#banner").inner_text())
    page.locator("#banner").click()
    page.wait_for_timeout(100)
    focus_state = page.locator("#optDeepgram").evaluate(
        """input => ({
          focused: document.activeElement === input,
          activeId: document.activeElement?.id || "",
          dialogOpen: input.closest("dialog")?.open || false,
          inputVisible: input.getClientRects().length > 0,
          inputTop: Math.round(input.getBoundingClientRect().top),
          viewportHeight: window.innerHeight
        })"""
    )
    results.check(
        "バナーからDeepgram欄へ移動",
        focus_state["focused"],
        json.dumps(focus_state, ensure_ascii=False),
    )
    page.locator('#dlgSettings button[value="close"]').click()


def full_session(page: Page, results: Results, browser_name: str, stats: dict) -> None:
    page.locator('[data-lang="ja"]').click()
    page.locator("#btnSwap").click()
    results.check("言語バーと入れ替え", page.locator("#dstName").inner_text() == "日本語")
    page.locator('[data-lang="en"]').click()
    page.locator("#btnStart").click()

    if browser_name == "Firefox":
        page.evaluate("window.__alt.injectForTest('Hullo.','en',[{text:'Hullo.',confidence:0.55}])")
        page.evaluate("window.__alt.injectForTest('Second.','en')")

    page.locator("#rows").get_by_text("修正後のこんにちは。").first.wait_for(timeout=18000)
    segments = page.evaluate("window.__alt.state.segments.map(s => ({raw:s.raw,text:s.text,translation:s.translation}))")
    results.check("認識結果を正しい側へ表示", "Corrected hello." in page.locator("#rows").inner_text())
    results.check("翻訳列を埋める", "修正後のこんにちは。" in page.locator("#rows").inner_text())
    results.check("補正文が元文を置き換える", any(s["raw"] != s["text"] for s in segments))
    page.evaluate(
        "window.__alt.injectForTest('Low confidence','en',[{text:'Low confidence',confidence:0.2}])"
    )
    page.locator("mark.low").first.wait_for()
    results.check("低信頼語をマークする", page.locator("mark.low").count() >= 1)

    page.wait_for_function("window.__alt.state.segments.every(s => s.status !== 'translating')")
    results.check(
        "gpt-6-lunaはreasoning effort none",
        ("gpt-6-luna", "none") in stats.get("reasoning", []),
        str(stats.get("reasoning")),
    )
    page.evaluate("window.__alt.state.settings.model = 'gpt-6.2-sol'")
    page.evaluate("window.__alt.injectForTest('sol-reasoning-test','en')")
    page.wait_for_function(
        "window.__alt.state.segments.some(s => s.raw === 'sol-reasoning-test' && s.status === 'ok')"
    )
    results.check(
        "gpt-6.2-solはreasoning effort low",
        ("gpt-6.2-sol", "low") in stats.get("reasoning", []),
        str(stats.get("reasoning")),
    )
    page.evaluate("window.__alt.state.settings.model = 'gpt-6-luna'")

    # multiではja/en以外のwordと、言語ラベルが誤っていても対象外文字体系を除外する。
    page.evaluate(
        """
        window.__alt.state.deepgram.language = 'auto';
        window.__alt.state.deepgram.message(JSON.stringify({
          type: 'Results', is_final: true, speech_final: true, start: 5, duration: 1,
          channel: { alternatives: [{
            transcript: 'こんにちは مرحبا 안녕',
            words: [
              {word:'こんにちは', start:5, end:5.3, language:'ja'},
              {word:'مرحبا', start:5.3, end:5.6, language:'ar'},
              {word:'안녕', start:5.6, end:6, language:'en'}
            ]
          }] }
        }));
        """
    )
    page.wait_for_function("window.__alt.state.segments.some(s => s.raw === 'こんにちは')")
    filtered_count = page.evaluate("window.__alt.state.segments.length")
    page.evaluate(
        """
        window.__alt.state.deepgram.message(JSON.stringify({
          type: 'Results', is_final: true, speech_final: true, start: 6, duration: 1,
          channel: { alternatives: [{
            transcript: 'مرحبا 안녕',
            words: [
              {word:'مرحبا', start:6, end:6.5, language:'ar'},
              {word:'안녕', start:6.5, end:7, language:'ko'}
            ]
          }] }
        }));
        window.__alt.state.deepgram.language = 'en';
        """
    )
    results.check(
        "自動モードでアラビア語とハングルを除外",
        page.evaluate("window.__alt.state.segments.length") == filtered_count,
    )
    page.locator("#btnSettings").click()
    language_log = page.locator("#diagnosticLog").inner_text()
    results.check(
        "対象外言語の除外を診断ログへ記録",
        "対象外言語 ar を除外" in language_log and "対象外言語 ko を除外" in language_log,
        language_log[-500:],
    )
    page.evaluate("document.querySelector('#dlgSettings').close()")

    if browser_name == "Chromium":
        page.wait_for_function("window.__alt.state.metrics.reconnects >= 2", timeout=12000)
        results.check("切断後に再接続する", stats["connections"] >= 2, str(stats))
        results.check("未確定音声を再送する", stats["audio_messages"] >= 2, str(stats))
        texts = page.evaluate("window.__alt.state.segments.map(s => s.raw)")
        results.check("再接続後に区間を重複しない", len(texts) == len(set(texts)), str(texts))

    # 429はテスト注入で翻訳キューを通す。
    page.evaluate("window.__alt.injectForTest('quota-trigger','en')")
    page.locator("#rows").get_by_text("翻訳できませんでした").wait_for(timeout=18000)
    results.check("OpenAI 429で区間を失敗表示", "翻訳できませんでした" in page.locator("#rows").inner_text())
    results.check("OpenAI残高不足を区別", "残高不足" in page.locator("#banner").inner_text())
    results.check("OpenAI残高不足は再試行しない", stats.get("quota_requests") == 1, str(stats))
    page.evaluate("window.__alt.resetQuotaForTest()")

    page.evaluate("window.__alt.injectForTest('hard-limit-trigger','en')")
    page.wait_for_function(
        "window.__alt.state.segments.some(s => s.raw === 'hard-limit-trigger' && s.status === 'error')",
        timeout=10000,
    )
    results.check(
        "OpenAI請求上限を混雑と誤判定しない",
        "残高不足" in page.locator("#banner").inner_text(),
        page.locator("#banner").inner_text(),
    )
    results.check(
        "OpenAI請求上限は再試行しない",
        stats.get("hard_limit_requests") == 1,
        str(stats),
    )
    page.evaluate("window.__alt.resetQuotaForTest()")

    page.evaluate("window.__alt.injectForTest('credit-trigger','en')")
    page.wait_for_function(
        "window.__alt.state.segments.some(s => s.raw === 'credit-trigger' && s.status === 'error')"
    )
    page.evaluate("window.__alt.injectForTest('credit-trigger-second','en')")
    page.wait_for_function(
        "window.__alt.state.segments.some(s => s.raw === 'credit-trigger-second' && s.status === 'error')"
    )
    credit_message = page.locator("#banner").inner_text()
    results.check(
        "credit_balance_exhaustedは再試行せず後続APIも停止",
        stats.get("credit_requests") == 1,
        str(stats),
    )
    results.check(
        "credit_balance_exhaustedの案内を表示",
        credit_message == (
            "OpenAI のクレジット残高が0です（credit_balance_exhausted）。"
            "platform.openai.com → Settings → Billing でクレジットを追加してください"
        ),
        credit_message,
    )
    page.evaluate("window.__alt.resetQuotaForTest()")

    page.evaluate("window.__alt.injectForTest('rate-trigger','en')")
    page.wait_for_function(
        "document.querySelector('#banner').textContent.includes('再試行')",
        timeout=5000,
    )
    results.check("OpenAI rate limitの再試行を表示", "再試行" in page.locator("#banner").inner_text())
    page.wait_for_function(
        "window.__alt.state.segments.some(s => s.raw === 'rate-trigger' && s.status === 'ok')",
        timeout=10000,
    )
    results.check("OpenAI rate limitを自動再試行", stats.get("rate_requests") == 3, str(stats))

    page.evaluate("window.__alt.injectForTest('model-trigger','en')")
    page.wait_for_function(
        "window.__alt.state.segments.some(s => s.raw === 'model-trigger' && s.status === 'error')",
        timeout=10000,
    )
    banner = page.locator("#banner").inner_text()
    results.check("OpenAI model_not_foundにモデル名を表示", "gpt-6-luna" in banner, banner)
    results.check("OpenAI model_not_foundで別モデルを案内", "gpt-6.2-sol" in banner, banner)

    page.wait_for_function(
        "window.__alt.state.segments.every(s => s.status !== 'translating')",
        timeout=10000,
    )
    before_batches = stats.get("batch_requests", 0)
    page.evaluate(
        """
        window.__alt.state.segments.splice(0);
        window.__alt.injectForTest('batch-one','en');
        window.__alt.injectForTest('batch-two','en');
        window.__alt.injectForTest('batch-three','en');
        """
    )
    page.wait_for_timeout(3000)
    batch_state = page.evaluate(
        "window.__alt.state.segments.filter(s => s.raw.startsWith('batch-')).map(s => ({raw:s.raw,status:s.status,translation:s.translation}))"
    )
    results.check(
        "同時に積み上がった3区間を1リクエストへまとめる",
        len(batch_state) == 3
        and all(item["status"] == "ok" for item in batch_state)
        and all(item["translation"].startswith("一括翻訳") for item in batch_state),
        f"stats={stats}, segments={batch_state}",
    )

    page.locator("#btnSettings").click()
    log_text = page.locator("#diagnosticLog").inner_text()
    results.check("診断ログにDeepgram応答内訳", "Results" in log_text and "empty" in log_text, log_text[-500:])
    results.check(
        "診断ログにOpenAI生エラー",
        "billing_hard_limit_reached" in log_text and "rate_limit_exceeded" in log_text,
        log_text[-500:],
    )
    results.check("診断ログにキーを含めない", OPENAI_KEY not in log_text and DEEPGRAM_KEY not in log_text)
    page.evaluate("document.querySelector('#dlgSettings').close()")

    page.evaluate("document.activeElement?.blur()")
    page.keyboard.press("Space")
    page.locator("#status").get_by_text("停止しました").wait_for(timeout=15000)
    results.check("スペースキーで停止", page.locator("#btnStart").get_attribute("aria-pressed") == "false")
    if browser_name == "Chromium":
        page.wait_for_function(
            "window.__alt.state.segments.some(s => s.raw === 'Last words')",
            timeout=3000,
        )
        results.check(
            "停止時に最後の語をflush",
            page.evaluate("window.__alt.state.segments.some(s => s.raw === 'Last words')"),
        )

    # transcriptがありwordsが省略された最終応答も捨てない。
    page.evaluate(
        """
        window.__alt.state.deepgram.message(JSON.stringify({
          type: 'Results', is_final: true, speech_final: true, start: 8, duration: 1,
          channel: { alternatives: [{ transcript: 'Transcript only.', words: [] }] }
        }));
        """
    )
    page.wait_for_function("window.__alt.state.segments.some(s => s.raw === 'Transcript only.')")
    results.check(
        "Deepgramのwords省略応答も表示",
        page.evaluate("window.__alt.state.segments.some(s => s.raw === 'Transcript only.')"),
    )


def audio_without_transcript(page: Page, results: Results, stats: dict) -> None:
    stats["empty_mode"] = True
    page.locator("#btnStart").click()
    page.wait_for_function("window.__alt.state.metrics.deepgramMessages > 0", timeout=10000)
    page.evaluate("window.__alt.audibleWithoutTextForTest()")
    banner = page.locator("#banner").inner_text()
    results.check("音声あり・空認識で言語設定バナー", "話す言葉の設定" in banner, banner)
    results.check("空のDeepgram応答を受信", page.evaluate("window.__alt.state.metrics.deepgramMessages > 0"))
    page.locator("#btnStart").click()
    page.locator("#status").get_by_text("停止しました").wait_for(timeout=12000)
    stats["empty_mode"] = False
    stats["connections"] = 0
    stats["audio_connections"] = 0
    stats["audio_messages"] = 0
    page.evaluate("window.__alt.state.metrics.reconnects = 0")


def history_and_exports(page: Page, results: Results) -> None:
    page.locator("#btnHistory").click()
    page.locator("#historyList li").first.wait_for()
    results.check("履歴を保存", page.locator("#historyList li").count() == 1)
    page.locator("#historyList li button").first.click()
    page.locator("#viewerBody .row").first.wait_for()
    results.check("履歴ビューに対応表", page.locator("#viewerBody .row").count() >= 1)
    with page.expect_download() as txt_download:
        page.locator('[data-export="txt"]').click()
    txt_path = txt_download.value.path()
    results.check("TXTを書き出す", "日本語:" in Path(txt_path).read_text(encoding="utf-8"))
    with page.expect_download() as csv_download:
        page.locator('[data-export="csv"]').click()
    csv_path = csv_download.value.path()
    header = Path(csv_path).read_text(encoding="utf-8-sig").splitlines()[0]
    results.check("CSVを書き出す", header.startswith("segment_id,timestamp,offset_sec"), header)
    page.on("dialog", lambda dialog: dialog.accept())
    page.locator("[data-delete-view]").click()
    page.locator("#historyEmpty").wait_for()
    results.check("履歴を個別削除", page.locator("#historyEmpty").is_visible())


def run_browser(browser_type: BrowserType, name: str, mobile: bool, full: bool) -> Results:
    results = Results(name)
    errors: list[str] = []
    console: list[str] = []
    stats = {"connections": 0, "audio_connections": 0, "audio_messages": 0}
    args = []
    launch = {"headless": True, "args": args}
    if name == "Chromium":
        args.extend(
            [
                "--use-fake-ui-for-media-stream",
                "--use-fake-device-for-media-stream",
                f"--use-file-for-fake-audio-capture={WAV}",
            ]
        )
    if name == "Firefox":
        launch["firefox_user_prefs"] = {
            "media.navigator.streams.fake": True,
            "media.navigator.permission.disabled": True,
        }
    browser = browser_type.launch(**launch)
    options = {"accept_downloads": True}
    if mobile:
        options.update({"viewport": {"width": 390, "height": 844}, "device_scale_factor": 3, "is_mobile": True, "has_touch": True})
    else:
        options["viewport"] = {"width": 1366, "height": 820}
    context = browser.new_context(**options)
    if name == "Chromium":
        context.grant_permissions(["microphone"], origin=BASE)
    page = context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: console.append(message.text))
    install_rejected_deepgram_mock(page)
    page.route("https://api.openai.com/**", openai_route_factory(stats))
    page.route_web_socket("wss://api.deepgram.com/**", deepgram_handler_factory(stats))
    page.goto(BASE)
    page.locator("#status").get_by_text("待機中").wait_for()

    check_layout(page, results, mobile)
    check_resampler(page, results)
    check_missing_key_banners(page, results)
    if mobile:
        page.locator("#btnSettings").click()
        results.check("iPhoneで設定ダイアログを表示", page.locator("#dlgSettings").is_visible())
        results.check("iPhoneでキー入力欄を表示", page.locator("#optOpenAI").is_visible())
        page.locator('#dlgSettings button[value="close"]').click()
        check_mobile_matrix(page, results)
        check_ios_visual_viewport(page, results)
        check_text_stress_matrix(page, results)
    else:
        save_keys(page, results)
    if full:
        if name == "Chromium":
            audio_without_transcript(page, results, stats)
        full_session(page, results, name, stats)
        history_and_exports(page, results)

    body = page.locator("body").inner_text()
    logs = "\n".join(console)
    results.check("キー全文を画面へ出さない", OPENAI_KEY not in body and DEEPGRAM_KEY not in body)
    results.check("キー全文をconsoleへ出さない", OPENAI_KEY not in logs and DEEPGRAM_KEY not in logs)
    results.check("JavaScriptエラーなし", not errors, "; ".join(errors))
    context.close()
    browser.close()
    return results


def main() -> int:
    ensure_wav()
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "-d", str(ROOT / "dist")],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1)
    all_results: list[Results] = []
    try:
        with sync_playwright() as playwright:
            only_webkit = "--webkit-only" in sys.argv
            if not only_webkit:
                all_results.append(run_browser(playwright.chromium, "Chromium", mobile=False, full=True))
                all_results.append(run_browser(playwright.firefox, "Firefox", mobile=False, full=True))
            all_results.append(run_browser(playwright.webkit, "WebKit iPhone 13", mobile=True, full=False))
            print("SKIP WebKit iPhone 13: ヘッドレスWebKitのマイク注入は不安定なためUI・設定のみ")
    finally:
        server.terminate()
        server.wait(timeout=5)
    passed = sum(result.passed for result in all_results)
    failed = sum(result.failed for result in all_results)
    print(f"TOTAL PASS={passed} FAIL={failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
