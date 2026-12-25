# BrosAI trajectory fine-tune — Colab T4, unsloth QLoRA
# Upload ds.jsonl + this file, then: !python train_colab.py
# Checkpoints + final model go to Google Drive so runtime disconnects
# don't lose progress. Optional env: MODEL=... EPOCHS=2 MAX_SEQ=4096
import os, glob, shutil, subprocess

MODEL_NAME = os.environ.get("MODEL", "unsloth/Qwen3-4B-unsloth-bnb-4bit")
DATA_FILE  = "/content/ds.jsonl"
MAX_SEQ    = int(os.environ.get("MAX_SEQ", "4096"))
EPOCHS     = float(os.environ.get("EPOCHS", "2"))
OUT_DIR    = "/content/brosai-ft"

# --- google drive for crash-safe checkpoints ---
DRIVE_DIR = "/content/drive/MyDrive/brosai-finetune"
os.makedirs(DRIVE_DIR, exist_ok=True)
CKPT_DIR  = os.path.join(DRIVE_DIR, "checkpoints")
os.makedirs(CKPT_DIR, exist_ok=True)

def backup_ckpt(trainer):
    """Copy latest checkpoint to Drive after each save."""
    try:
        cks = sorted(glob.glob("/content/out/checkpoint-*"))
        if not cks: return
        latest = cks[-1]
        dest = os.path.join(CKPT_DIR, os.path.basename(latest))
        if not os.path.exists(dest):
            subprocess.run(["cp", "-r", latest, dest], check=False)
            print("checkpoint backed up ->", dest, flush=True)
    except Exception as e:
        print("ckpt backup failed:", e, flush=True)

print("installing unsloth ...", flush=True)
os.system("pip install -q unsloth datasets trl peft accelerate bitsandbytes sentencepiece protobuf")

from unsloth import FastLanguageModel
from trl import SFTConfig, SFTTrainer

ds = None
try:
    from datasets import load_dataset
    ds = load_dataset("json", data_files=DATA_FILE, split="train")
except Exception as e:
    print("dataset load failed:", e)
    raise
print("raw examples:", len(ds), flush=True)

def norm(ex):
    msgs = []
    for m in ex["messages"]:
        mm = {"role": m["role"], "content": m.get("content") or ""}
        if m.get("tool_calls"):
            mm["tool_calls"] = m["tool_calls"]
        msgs.append(mm)
    return {"messages": msgs}

ds = ds.map(norm).filter(lambda x: len(x["messages"]) >= 2)
print("kept:", len(ds), flush=True)

model, tokenizer = FastLanguageModel.from_pretrained(
    model_name=MODEL_NAME, max_seq_length=MAX_SEQ, load_in_4bit=True)

model = FastLanguageModel.get_peft_model(
    model, r=16, lora_alpha=16, lora_dropout=0,
    target_modules=["q_proj","k_proj","v_proj","o_proj","gate_proj","up_proj","down_proj"],
    use_gradient_checkpointing="unsloth")

trainer = SFTTrainer(
    model=model, tokenizer=tokenizer, train_dataset=ds,
    args=SFTConfig(
        output_dir="/content/out",
        per_device_train_batch_size=2,
        gradient_accumulation_steps=4,
        num_train_epochs=EPOCHS,
        learning_rate=2e-4,
        lr_scheduler_type="cosine",
        warmup_ratio=0.03,
        logging_steps=5,
        save_strategy="epoch",
        train_on_responses_only=True,
        dataset_num_proc=2,
    ))

# wrap trainer.train to backup after each checkpoint save
orig_save = trainer._save_checkpoint
def save_and_backup(*a, **k):
    r = orig_save(*a, **k)
    backup_ckpt(trainer)
    return r
trainer._save_checkpoint = save_and_backup

trainer.train()

model.save_pretrained_merged(OUT_DIR, tokenizer, save_method="merged_16bit")
print("merged ->", OUT_DIR, flush=True)

# final backup to Drive (survives runtime death)
dest = os.path.join(DRIVE_DIR, "brosai-ft")
if os.path.exists(dest): shutil.rmtree(dest)
shutil.copytree(OUT_DIR, dest)
print("backed up ->", dest, flush=True)
print("DONE")
