"""Builds the Orbit Escrow v2 demo video fully locally ($0):
  1. edge_tts narration per segment (en-US-AndrewNeural)
  2. Playwright records the REAL upgraded live app on Stellar Testnet:
     - 30-second plain explainer + 6-language switcher preview
     - Healthy BTC oracle (ML-DSA-44 on-chain verification)
     - Slow SLA breach (instant refund + 2x bond slash)
     - Forged PQ signature (1-bit flip rejected on-chain)
     - Custom HTTPS JSON API gateway + Sponsored Free Trial & Security Controls
     - On-chain Audit Trail + x402 discovery + SDK/MCP + SECURITY.md outro
  3. FFmpeg mixes voice-over + burned subtitles into 1600x960 H.264 MP4
Run: py -3.11 build_video_v2.py
"""
import asyncio
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
import edge_tts
from playwright.async_api import async_playwright

URL = "https://orbit-escrow-stellar.vercel.app"
VOICE = "en-US-AndrewNeural"
W, H = 1600, 960
HERE = Path(__file__).parent
OUT = HERE / "out_v2"
OUT.mkdir(exist_ok=True)
FFMPEG_BIN = r"C:\ffmpeg\bin"
if FFMPEG_BIN not in os.environ.get("PATH", ""):
    os.environ["PATH"] = FFMPEG_BIN + os.pathsep + os.environ.get("PATH", "")

SEGS = [
    (
        "intro",
        "AI agents are starting to buy data and APIs, one call at a time. "
        "This is Orbit Escrow v2 on Stellar Protocol 30, built with a thirty-second plain-language guide, "
        "six languages, and optional Freighter wallet signing.",
    ),
    (
        "healthy",
        "The agent locks the call fee in a hardened Soroban escrow with a max-price slippage guard. "
        "Five live exchanges answer for Bitcoin. Our verifier signs the outcome with post-quantum M L D S A 44, "
        "bound to this exact contract address, and Stellar verifies it natively on chain before paying the provider.",
    ),
    (
        "slow",
        "When a provider stalls past its 3500 millisecond S L A guarantee, "
        "the contract immediately refunds the agent and slashes two times the call price from the provider's bond.",
    ),
    (
        "forge",
        "If an attacker flips even a single bit of the post-quantum signature, "
        "the Soroban host rejects settlement on chain with a crypto error. Funds stay safely locked until reclaim.",
    ),
    (
        "custom_controls",
        "Any public HTTPS JSON endpoint can be escrowed through our SSRF-safe gateway with dot-path field validation. "
        "Below, live on-chain SpendGuard, admin kill-switch, and anti-Sybil sponsored free-trial pools protect both payers and providers.",
    ),
    (
        "outro",
        "Finally, the live on-chain audit trail, machine-readable x402 manifest, zero-dependency SDK, "
        "and stdio MCP server let real AI agents integrate in minutes. Verified by twenty Rust security tests and open source on GitHub. "
        "Orbit Escrow: pay for what you actually get.",
    ),
]


def dur(p: Path) -> float:
    r = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
        capture_output=True,
        text=True,
        check=True,
    )
    return float(r.stdout.strip())


async def make_audio() -> dict[str, float]:
    """Use one consistent voice across all segments (edge_tts first, fallback all-gTTS)."""
    from gtts import gTTS
    d: dict[str, float] = {}
    edge_ok = True
    for name, text in SEGS:
        mp3 = OUT / f"{name}.mp3"
        try:
            comm = edge_tts.Communicate(text, VOICE, rate="+4%")
            await comm.save(str(mp3))
            d[name] = dur(mp3)
            print(f"audio {name} (edge_tts): {d[name]:.2f}s", flush=True)
            await asyncio.sleep(1.5)
        except Exception as e:
            print(f"edge_tts failed for {name} ({type(e).__name__}); switching ALL segments to gTTS for uniform voice", flush=True)
            edge_ok = False
            break
    if not edge_ok:
        d = {}
        for name, text in SEGS:
            mp3 = OUT / f"{name}.mp3"
            gTTS(text=text, lang="en", tld="com", slow=False).save(str(mp3))
            d[name] = dur(mp3)
            print(f"audio {name} (gTTS): {d[name]:.2f}s", flush=True)
    return d


async def record(d: dict[str, float]) -> tuple[Path, dict[str, float]]:
    rec_dir = OUT / "rec"
    if rec_dir.exists():
        shutil.rmtree(rec_dir)
    rec_dir.mkdir(parents=True, exist_ok=True)

    starts: dict[str, float] = {}
    async with async_playwright() as p:
        b = await p.chromium.launch()
        ctx = await b.new_context(
            viewport={"width": W, "height": H},
            record_video_dir=str(rec_dir),
            record_video_size={"width": W, "height": H},
        )
        page = await ctx.new_page()
        t0 = time.time()
        await page.add_init_script(
            """
            window.addEventListener('DOMContentLoaded', () => {
              const d = document.createElement('div');
              d.style.cssText = 'position:fixed;z-index:99999;width:22px;height:22px;border-radius:50%;background:rgba(124,245,200,.85);pointer-events:none;transform:translate(-50%,-50%);box-shadow:0 0 0 5px rgba(124,245,200,.25);transition:transform .08s';
              document.body.appendChild(d);
              document.addEventListener('mousemove', e => { d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; });
            });
            """
        )
        await page.goto(URL, wait_until="networkidle", timeout=60000)
        await page.wait_for_timeout(1200)

        async def seg(name: str, action=None):
            starts[name] = time.time() - t0
            print(f"seg {name} start @ {starts[name]:.2f}s", flush=True)
            seg_end = time.time() + d[name] + 1.0
            if action:
                await action()
            rest = seg_end - time.time()
            if rest > 0:
                await page.wait_for_timeout(int(rest * 1000))

        async def intro_tour():
            await page.locator("details.explainer summary").click()
            await page.wait_for_timeout(2600)
            await page.locator("select.lang-select").select_option("tr")
            await page.wait_for_timeout(1400)
            await page.locator("select.lang-select").select_option("ja")
            await page.wait_for_timeout(1200)
            await page.locator("select.lang-select").select_option("en")
            await page.wait_for_timeout(800)
            await page.locator("details.explainer summary").click()
            await page.wait_for_timeout(400)

        async def run_card(i: int):
            await page.evaluate("window.scrollTo({top: 0, behavior: 'smooth'})")
            await page.wait_for_timeout(500)
            btn = page.locator(".card button").nth(i)
            box = await btn.bounding_box()
            await page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=18)
            await page.wait_for_timeout(250)
            await btn.click()
            await page.wait_for_timeout(400)
            await page.wait_for_function(
                "() => !document.querySelector('.card button').disabled",
                timeout=120000,
            )
            await page.wait_for_timeout(400)
            result_panel = page.locator(".panel").nth(1)
            await result_panel.scroll_into_view_if_needed()
            await page.mouse.wheel(0, 100)
            await page.wait_for_timeout(1200)

        async def custom_and_controls():
            # Scroll to Custom HTTPS JSON API gateway & Controls
            await page.locator(".panel").first.scroll_into_view_if_needed()
            await page.wait_for_timeout(2200)
            await page.locator(".ctrl-grid").scroll_into_view_if_needed()
            await page.wait_for_timeout(2600)

        async def outro_scroll():
            await page.evaluate("window.scrollTo({top: document.body.scrollHeight * 0.72, behavior: 'smooth'})")
            await page.wait_for_timeout(3200)
            await page.evaluate("window.scrollTo({top: document.body.scrollHeight, behavior: 'smooth'})")
            await page.wait_for_timeout(2500)

        await seg("intro", intro_tour)
        await seg("healthy", lambda: run_card(0))
        await seg("slow", lambda: run_card(2))
        await seg("forge", lambda: run_card(4))
        await seg("custom_controls", custom_and_controls)
        await seg("outro", outro_scroll)

        await page.wait_for_timeout(1500)
        await ctx.close()
        await b.close()

    vid = sorted(rec_dir.glob("*.webm"), key=os.path.getmtime)[-1]
    return vid, starts


def srt_time(t: float) -> str:
    h = int(t // 3600)
    m = int(t % 3600 // 60)
    s = t % 60
    return f"{h:02}:{m:02}:{s:06.3f}".replace(".", ",")


def build_srt(starts: dict[str, float], d: dict[str, float]):
    lines, n = [], 1
    for name, text in SEGS:
        sents = re.split(r"(?<=[.:])\s+", text.strip())
        total = sum(len(s) for s in sents)
        t = starts[name] + 0.1
        for s in sents:
            share = d[name] * len(s) / total
            lines += [str(n), f"{srt_time(t)} --> {srt_time(t + share)}", s, ""]
            t += share
            n += 1
    (OUT / "subs.srt").write_text("\n".join(lines), encoding="utf-8")


def compose(vid: Path, starts: dict[str, float]):
    inputs = ["-i", str(vid)]
    filt = []
    for i, (name, _) in enumerate(SEGS, start=1):
        inputs += ["-i", str(OUT / f"{name}.mp3")]
        ms = int(starts[name] * 1000)
        filt.append(f"[{i}:a]adelay={ms}|{ms}[a{i}]")
    mix = "".join(f"[a{i}]" for i in range(1, len(SEGS) + 1))
    filt.append(f"{mix}amix=inputs={len(SEGS)}:duration=longest:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]")
    vf = "subtitles=out_v2/subs.srt:force_style='FontName=Arial,FontSize=12,PrimaryColour=&H00FFFFFF,BackColour=&H99000000,BorderStyle=3,Outline=3,Shadow=0,MarginV=14'"
    out_mp4 = HERE / "out" / "orbit_escrow_demo_v2.mp4"
    out_mp4.parent.mkdir(exist_ok=True)
    cmd = [
        "ffmpeg", "-y", *inputs,
        "-filter_complex", ";".join(filt),
        "-map", "0:v", "-map", "[aout]",
        "-vf", vf,
        "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "160k",
        "-movflags", "+faststart",
        "-shortest",
        str(out_mp4),
    ]
    subprocess.run(cmd, check=True, cwd=HERE)


async def main():
    d = await make_audio()
    vid, starts = await record(d)
    (OUT / "starts.json").write_text(json.dumps(starts, indent=2), encoding="utf-8")
    build_srt(starts, d)
    compose(vid, starts)
    out_mp4 = HERE / "out" / "orbit_escrow_demo_v2.mp4"
    print(f"DONE: {out_mp4} ({dur(out_mp4):.1f}s, {out_mp4.stat().st_size / 1e6:.2f} MB)", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
