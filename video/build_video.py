"""Builds the Orbit Escrow demo video fully locally ($0):
  1. edge_tts narration per segment (en-US-AndrewNeural)
  2. Playwright records the REAL live app while running the 4 key scenarios on Stellar Testnet
  3. FFmpeg mixes voice-over + burned subtitles into 1600x960 H.264 MP4
Run: py -3.11 build_video.py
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
OUT = HERE / "out"
OUT.mkdir(exist_ok=True)

SEGS = [
    (
        "intro",
        "AI agents are starting to buy data and APIs, one call at a time. "
        "Today the buyer pays first and just hopes. If the API is slow, wrong, or down, the money is gone. "
        "This is Orbit Escrow, built on Stellar Protocol 30.",
    ),
    (
        "healthy",
        "Here is how it works. The agent locks the price of one call in a Soroban smart contract. "
        "The provider queries five live exchanges for the Bitcoin price. "
        "A verifier measures latency and quality, then signs the outcome with a post-quantum M L D S A 44 signature. "
        "The contract verifies it natively on chain and pays the provider. Every step is a real Stellar testnet transaction.",
    ),
    (
        "slow",
        "Now the provider breaks its promise and stalls past its 3500 millisecond latency guarantee. "
        "The contract automatically refunds the agent and slashes two times the call price from the provider's bond, paid straight to the agent.",
    ),
    (
        "drift",
        "Next, bad data. One weather sensor drifts by eighteen degrees Celsius. "
        "The three agencies no longer agree, so the verifier signs a failure. Again: instant refund, and the provider's bond is slashed.",
    ),
    (
        "forge",
        "Finally, cryptographic security. An attacker flips a single bit of the post-quantum signature. "
        "The Soroban host rejects it on chain with a crypto error. The agent's funds stay safe and can be reclaimed after expiry.",
    ),
    (
        "outro",
        "The live state panel reads each provider's served count, breaches, and remaining bond directly from Stellar. "
        "All code is open source on GitHub and written during this hackathon. Orbit Escrow: pay for what you actually get.",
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
    d: dict[str, float] = {}
    for name, text in SEGS:
        mp3 = OUT / f"{name}.mp3"
        comm = edge_tts.Communicate(text, VOICE, rate="+4%")
        await comm.save(str(mp3))
        d[name] = dur(mp3)
        print(f"audio {name}: {d[name]:.2f}s", flush=True)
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
        await page.wait_for_timeout(1500)

        async def seg(name: str, action=None):
            starts[name] = time.time() - t0
            print(f"seg {name} start @ {starts[name]:.2f}s", flush=True)
            seg_end = time.time() + d[name] + 1.0
            if action:
                await action()
            rest = seg_end - time.time()
            if rest > 0:
                await page.wait_for_timeout(int(rest * 1000))

        async def run_card(i: int):
            await page.evaluate("window.scrollTo({top: 0, behavior: 'smooth'})")
            await page.wait_for_timeout(600)
            btn = page.locator(".card button").nth(i)
            box = await btn.bounding_box()
            await page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=22)
            await page.wait_for_timeout(350)
            await btn.click()
            await page.wait_for_timeout(500)
            # Wait until the scenario finishes (buttons re-enable)
            await page.wait_for_function(
                "() => !document.querySelector('.card button').disabled",
                timeout=120000,
            )
            await page.wait_for_timeout(400)
            await page.locator(".panel").first.scroll_into_view_if_needed()
            await page.mouse.wheel(0, 140)
            await page.wait_for_timeout(1200)

        await seg("intro")
        await seg("healthy", lambda: run_card(0))
        await seg("slow", lambda: run_card(2))
        await seg("drift", lambda: run_card(3))
        await seg("forge", lambda: run_card(4))

        async def to_state():
            await page.evaluate("window.scrollTo({top: document.body.scrollHeight, behavior: 'smooth'})")
            await page.wait_for_timeout(1500)

        await seg("outro", to_state)
        await page.wait_for_timeout(1800)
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
    vf = "subtitles=out/subs.srt:force_style='FontName=Arial,FontSize=12,PrimaryColour=&H00FFFFFF,BackColour=&H99000000,BorderStyle=3,Outline=3,Shadow=0,MarginV=14'"
    out_mp4 = OUT / "orbit_escrow_demo.mp4"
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
    out_mp4 = OUT / "orbit_escrow_demo.mp4"
    print(f"DONE: {out_mp4} ({dur(out_mp4):.1f}s, {out_mp4.stat().st_size / 1e6:.2f} MB)", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
