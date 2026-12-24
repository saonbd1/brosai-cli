# Kaggle llama-server + Cloudflare tunnel

Serve a GPU model from a Kaggle notebook and expose it to BrosAI through
a Cloudflare named tunnel. Same pattern as `tools/colab-serve.md`.

Kaggle gives ~30 GPU-hours/week, sessions ~9-12h — a renewable scratch
GPU slot, not always-on infra.

## One-time setup

1. **Tunnel**: created via Cloudflare API — `kaggle-llm` →
   `kaggle-llm.saonbd.bond` → `http://localhost:8080`.
2. **DNS**: CNAME `kaggle-llm` → `<tunnel-id>.cfargotunnel.com` (proxied).
   Ask Devin or add in dash.cloudflare.com → saonbd.bond → DNS.

## Notebook cells

New Kaggle notebook → right sidebar: **Accelerator = GPU T4 x2**,
**Internet = On**.

Paste the cell from the session file (contains the tunnel token —
keep it out of the repo) or rebuild it:

```python
import subprocess, secrets, time, os, glob

WORK = "/kaggle/working/llm"; os.makedirs(WORK, exist_ok=True); os.chdir(WORK)

# llama.cpp prebuilt binary (resolve latest release tag)
import urllib.request, json
if not os.path.exists("llama.zip"):
    tag = json.load(urllib.request.urlopen(
        "https://api.github.com/repos/ggml-org/llama.cpp/releases/latest"))["tag_name"]
    url = f"https://github.com/ggml-org/llama.cpp/releases/download/{tag}/llama-{tag}-bin-ubuntu-x64.zip"
    subprocess.run(f"wget -q '{url}' -O llama.zip", shell=True)
subprocess.run("unzip -oq llama.zip", shell=True)
BIN = os.path.abspath((glob.glob("bin/llama-server") + glob.glob("build/bin/llama-server"))[0])

# model - Qwen3-30B-A3B MoE Q4_K_M (~19GB), swap repo/pattern for others
from huggingface_hub import snapshot_download
p = snapshot_download("unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF",
                      allow_patterns=["*Q4_K_M*.gguf"])
MODEL = glob.glob(p + "/*Q4_K_M*.gguf")[0]

API_KEY = secrets.token_hex(16)
subprocess.Popen([BIN, "-m", MODEL, "--port", "8080", "-c", "32768",
                  "-ngl", "99", "--api-key", API_KEY, "--jinja"],
                 stdout=open("/kaggle/working/llama.log","w"),
                 stderr=subprocess.STDOUT, start_new_session=True)

subprocess.run("wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O cloudflared && chmod +x cloudflared", shell=True)
subprocess.Popen(["./cloudflared","tunnel","--no-autoupdate","run","--token","<TUNNEL_TOKEN>"],
                 stdout=open("/kaggle/working/cf.log","w"),
                 stderr=subprocess.STDOUT, start_new_session=True)
print("PUBLIC URL : https://kaggle-llm.saonbd.bond/v1")
print("API KEY    :", API_KEY)
```

First run: ~10-20 min (binary + 19GB model + load). Later runs in the
same session skip downloads if files persist in `/kaggle/working`.

## Then

Send Devin the API key -> provider `kaggle-qwen3` is registered in
`secrets.ts` on next release, or reuse via `custom`/configure endpoint.
