# BrosAI fine-tune on Kaggle (free GPU)

QLoRA-tune a small model on your own BrosAI trajectories, then serve it
from the VM's llama.cpp. Total Kaggle GPU time: ~1–2h (well under the
30h/week free quota).

## 1. Export your dataset (on your PC)

```bash
cd brosai-cli
node tools/dataset-export.mjs --days 60 --out ds.jsonl
```

Keep the default filters — they already drop cancelled/errored runs.
For better data, run more tasks first; 50–500 clean trajectories is a
good starting set.

## 2. Upload to Kaggle

- kaggle.com → **New Notebook** → name it `brosai-finetune`
- In the notebook, click **Add Input** → **Upload** → pick `ds.jsonl`
  (or drag it into `/kaggle/working/`)
- Settings (right sidebar): **Accelerator = GPU T4 x2** (use one),
  **Internet = On**

## 3. Run `train.ipynb` top to bottom

- Installs unsloth, loads `ds.jsonl` (OpenAI `messages` format — tool
  calls and tool results are preserved)
- QLoRA on **Qwen3-4B** by default (fits T4 16GB comfortably; set
  `MODEL_NAME = "unsloth/Qwen3-8B-unsloth-bnb-4bit"` for 8B — tighter,
  drop `MAX_SEQ_LEN` to 2048 if OOM)
- Trains ~2 epochs, merges, saves to `/kaggle/working/brosai-ft`

## 4. Download + convert to GGUF

- In Kaggle: download the `brosai-ft` folder (or push to a HF repo
  from the last cell — uncomment it)
- On the VM (has llama.cpp already):

```bash
# convert_hf_to_gguf needs the llama.cpp python env
cd ~/llama.cpp/llama-b13034
pip install -r requirements.txt   # or: pip install torch gguf
python convert_hf_to_gguf.py /path/to/brosai-ft --outfile ~/llama-models/brosai-ft-f16.gguf
# then quantize (llama-quantize binary ships in the release)
./llama-quantize ~/llama-models/brosai-ft-f16.gguf ~/llama-models/brosai-ft-q4_k_m.gguf Q4_K_M
```

- Add a second `llama-server` instance on another port (e.g. 8086) or
  swap the model in `llama.service`, restart, and pick it in BrosAI's
  provider config (`baseUrl http://127.0.0.1:8086/v1`).

## Expectations

- Gains: tool-call format, reply style, your conventions — *style* more
  than *capability*. An 8B tuned ≈ untuned 8B with better habits.
- Keep the untuned model as fallback; only promote if it doesn't regress
  on your usual tasks.
