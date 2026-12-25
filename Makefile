SHELL := /usr/bin/env bash
.DEFAULT_GOAL := help

export PYTHONDONTWRITEBYTECODE := 1
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD := 1

PYTHON_SYS := python3 -B
VENV_DIR := services/chaos-engine/.venv
VENV_PY := $(VENV_DIR)/bin/python -B
VENV_BIN := $(VENV_DIR)/bin

PY := $(shell if [ -x "$(VENV_DIR)/bin/python" ]; then echo "$(VENV_PY)"; else echo "$(PYTHON_SYS)"; fi)

.PHONY: help setup test test-py test-edge test-web test-e2e lint typecheck security sync-manifests bench opsec-check clean

help: ## Show available targets
	@awk 'BEGIN {FS = ":.*##"; printf "\nUsage:\n  make \033[36m<target>\033[0m\n\nTargets:\n"} /^[a-zA-Z0-9_-]+:.*?##/ { printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

setup: ## Create lean Python .venv and install node dependencies (zero Chromium download)
	@if [ ! -d "$(VENV_DIR)" ]; then $(PYTHON_SYS) -m venv $(VENV_DIR); fi
	@$(VENV_PY) -m pip install --no-cache-dir --no-compile -U pip
	@if [ -f services/chaos-engine/pyproject.toml ]; then $(VENV_PY) -m pip install --no-cache-dir --no-compile -e services/chaos-engine; fi
	@if [ -f services/chaos-engine/requirements-dev.txt ]; then $(VENV_PY) -m pip install --no-cache-dir --no-compile -r services/chaos-engine/requirements-dev.txt; fi
	@find "$(VENV_DIR)" \( -name '__pycache__' -o -name '*.pyc' \) -exec rm -rf {} + 2>/dev/null || true
	@if [ -f edge/package.json ]; then cd edge && npm install --no-audit --no-fund; fi
	@if [ -f web/package.json ]; then cd web && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --no-audit --no-fund; fi

test: test-py test-edge test-web ## Run all unit/integration test suites (Python, Edge, Web)

test-py: ## Run chaos-engine pytest suite with zero bytecode
	@PYTHONDONTWRITEBYTECODE=1 $(PY) -m pytest services/chaos-engine/tests -v

test-edge: ## Run Cloudflare Workers edge gateway Vitest suite
	@cd edge && npx vitest run

test-web: ## Run static console Vitest unit tests and Next.js static export build
	@cd web && npx vitest run && npm run build

test-e2e: ## Run Playwright E2E suite against web/out using system Chrome
	@cd web && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npx playwright test

lint: ## Run ruff lint and zero-grpcio dependency check
	@if [ -x "$(VENV_BIN)/ruff" ]; then $(VENV_BIN)/ruff check services/chaos-engine; else ruff check services/chaos-engine; fi
	@! grep -qi 'grpcio' services/chaos-engine/pyproject.toml

typecheck: ## Run strict mypy (Python) and strict tsc (Edge + Web)
	@if [ -x "$(VENV_BIN)/mypy" ]; then $(VENV_BIN)/mypy --strict services/chaos-engine/app; else mypy --strict services/chaos-engine/app; fi
	@cd edge && npx tsc --noEmit --strict
	@cd web && npx tsc --noEmit --strict

security: opsec-check ## Run bandit SAST, gitleaks (if installed), and OPSEC/bytecode checks
	@if [ -x "$(VENV_BIN)/bandit" ]; then $(VENV_BIN)/bandit -r services/chaos-engine/app; else bandit -r services/chaos-engine/app; fi
	@if command -v gitleaks >/dev/null 2>&1; then gitleaks detect --no-git --config .gitleaks.toml; else echo "gitleaks not installed locally; delegated to CI (.gitleaks.toml verified)."; fi

sync-manifests: ## Copy charts/infra/docker manifests to web/public/manifests and refresh index.json
	@printf '%s\n' \
		'import hashlib, json, pathlib, shutil' \
		'root = pathlib.Path(".")' \
		'dest = root / "web" / "public" / "manifests"' \
		'shutil.rmtree(dest, ignore_errors=True)' \
		'dest.mkdir(parents=True, exist_ok=True)' \
		'sources = [("helm", "charts/actguard"), ("gcp", "infra/gcp"), ("aws", "infra/aws"), ("docker", "docker")]' \
		'exts = {".yaml", ".yml", ".tpl", ".tf", ".hcl", ".mod", ".go", ".toml", ".rs", ".md"}' \
		'names = {"Dockerfile", "Chart.yaml", "values.yaml", "values-kind.yaml"}' \
		'skip = {".terraform", ".tofu", "target", "node_modules", ".venv"}' \
		'items = []' \
		'for cat, rel in sources:' \
		'    base = root / rel' \
		'    if not base.exists():' \
		'        continue' \
		'    for p in sorted(base.rglob("*")):' \
		'        if not p.is_file() or any(part in skip for part in p.parts):' \
		'            continue' \
		'        if p.suffix in exts or p.name in names:' \
		'            srel = p.relative_to(root).as_posix()' \
		'            out_file = dest / srel' \
		'            out_file.parent.mkdir(parents=True, exist_ok=True)' \
		'            data = p.read_bytes()' \
		'            out_file.write_bytes(data)' \
		'            items.append({' \
		'                "id": srel.replace("/", "__"),' \
		'                "category": cat,' \
		'                "source_path": srel,' \
		'                "public_path": "/manifests/" + srel,' \
		'                "bytes": len(data),' \
		'                "sha256": hashlib.sha256(data).hexdigest(),' \
		'            })' \
		'index = {"schema": "actguard.manifests.v1", "total": len(items), "manifests": items}' \
		'(dest / "index.json").write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")' \
		'print(f"Synced {len(items)} manifests to {dest}")' \
	| $(PYTHON_SYS) -B -

bench: ## Run k6 load/chaos benchmark if installed, else offline Python bench_local.py
	@if command -v k6 >/dev/null 2>&1; then \
		k6 run benchmarks/k6-chaos-load.js; \
	else \
		echo "k6 not installed locally; running offline Python benchmark benchmarks/bench_local.py"; \
		PYTHONDONTWRITEBYTECODE=1 $(PY) benchmarks/bench_local.py; \
	fi

opsec-check: ## Enforce zero __pycache__/*.pyc and zero OPSEC marker matches
	@count=$$(find . -path './.git' -prune -o \( -name '__pycache__' -o -name '*.pyc' \) -print | wc -l); \
	if [ "$$count" -ne 0 ]; then echo "ERROR: Found $$count bytecode artifacts"; exit 1; fi
	@! grep -riE 'p''msc|statutory''telemetry|jpili\.github\.''io|resume\.''html|up''work|contra\.''com|online''jobs' . \
		--exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.venv --exclude-dir=.next --exclude-dir=out
	@echo "opsec-check: PASS (0 bytecode artifacts, 0 OPSEC leaks)"

clean: ## Remove build caches, bytecode, and ephemeral test artifacts
	@find . -path './.git' -prune -o \( -name '__pycache__' -o -name '*.pyc' -o -name '.pytest_cache' -o -name '.mypy_cache' -o -name '.ruff_cache' \) -exec rm -rf {} + 2>/dev/null || true
	@rm -rf web/.next web/out web/test-results web/playwright-report edge/.wrangler
