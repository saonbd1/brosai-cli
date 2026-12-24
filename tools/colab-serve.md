# Expose Colab llama-server via Cloudflare named tunnel

Stable hostname (e.g. `colab-llm.saonbd.bond`) instead of random
trycloudflare URLs. Two parts: a one-time tunnel in the CF dashboard,
then one paste-cell in the Colab notebook.

Colab free sessions die after ~12h — the tunnel survives (it's
dashboard-side) but the VM behind it doesn't. Restart = rerun the cell.

## Part 1 — create the tunnel (Cloudflare dashboard, once)

1. https://one.dash.cloudflare.com → **Networks → Connectors** →
   **Add tunnel** → connector **cloudflared** → name `colab-llm`
2. Public hostname: `colab-llm.saonbd.bond` → service `http://localhost:8080`
3. Next step shows the install command — **skip it**, copy the
   **tunnel token** (long `eyJ...` string) instead.

## Part 2 — paste this ONE cell into the Colab notebook

Replaces `<TUNNEL_TOKEN>` with the token from Part 1:

```python
import subprocess, secrets, time, re, os, urllib.request, shlex

TUNNEL_TOKEN = "<TUNNEL_TOKEN>"
PORT = 8080
API_KEY = secrets.token_hex(16)

# --- 1. find the running llama-server and steal its args ---
ps = subprocess.run(['bash','-c',
    "ps -eo pid,args | grep '[l]lama-server'"],
    capture_output=True, text=True).stdout.strip()
print("detected:\n" + ps)
lines = [l for l in ps.splitlines() if 'llama-server' in l]
assert lines, "no llama-server running - start it first"

pid, argstr = lines[0].split(None, 1)
args = shlex.split(argstr)
# drop the binary path; keep everything else
args = args[1:]
# strip any existing api-key pair so ours wins
clean = []
skip = False
for i,a in enumerate(args):
    if skip: skip=False; continue
    if a == '--api-key': skip=True; continue
    if a.startswith('--api-key='): continue
    clean.append(a)
args = clean

subprocess.run(['kill', pid])
time.sleep(3)

newcmd = ['<LLAMA_SERVER_PATH>'] + args + ['--api-key', API_KEY]
# llama-server path = first token of the ps line's command
binpath = argstr.split()[0]
newcmd[0] = binpath
print('Relaunch:', ' '.join(newcmd))
subprocess.Popen(newcmd, stdout=open('/content/llama.log','w'),
                 stderr=subprocess.STDOUT, start_new_session=True)
time.sleep(20)

# --- 2. verify locally ---
req = urllib.request.Request(f'http://127.0.0.1:{PORT}/v1/models',
                             headers={'Authorization': f'Bearer {API_KEY}'})
try:
    print('local /v1/models:', urllib.request.urlopen(req, timeout=10).status)
except Exception as e:
    print('local check FAILED:', e)
    print(open('/content/llama.log').read()[-2000:])

# --- 3. cloudflared named tunnel ---
os.system('wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O /content/cloudflared && chmod +x /content/cloudflared')
subprocess.Popen(['/content/cloudflared','tunnel','--no-autoupdate','run','--token',TUNNEL_TOKEN],
                 stdout=open('/content/cf.log','w'), stderr=subprocess.STDOUT,
                 start_new_session=True)
time.sleep(12)
print(open('/content/cf.log').read()[-1500:])

print('\n==============================')
print('PUBLIC URL : https://colab-llm.saonbd.bond/v1')
print('API KEY    :', API_KEY)
print('==============================')
```

Notes:
- The cell kills and relaunches llama-server with **your existing args**
  (model path, ctx size, threads) plus `--api-key` — nothing else changes.
- If `ps` shows the server was started differently (e.g. inside a
  `%%bash` script or docker), paste its launch command instead and I'll
  adjust.
- Tunnel token never touches BrosAI config — only the API key + URL do.

## Part 3 — wire into BrosAI

Send me the printed **API KEY** (URL is fixed: `colab-llm.saonbd.bond`).
I'll add provider `colab-gptoss` to `~/.brosai/config.json`; the new
context auto-detection reads `n_ctx` from `/props` automatically.

## Fallback — quick tunnel (no CF account needed)

If the named tunnel gives trouble, swap Part 3 for:

```python
subprocess.Popen(['/content/cloudflared','tunnel','--no-autoupdate','--url',
                  f'http://127.0.0.1:{PORT}'],
                 stdout=open('/content/cf.log','w'), stderr=subprocess.STDOUT,
                 start_new_session=True)
time.sleep(10)
import re
m = re.search(r'https://[\w-]+\.trycloudflare\.com', open('/content/cf.log').read())
print('PUBLIC URL :', m.group(0) + '/v1' if m else 'retry Cell 3')
```
