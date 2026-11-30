# 本地校验统一入口——步骤与 .github/workflows 各闸一一对应(web / ai-exec / backend / hygiene)。
# 依赖安装自理:cd web|ai-exec && npm ci

.PHONY: help check check-web check-exec check-backend check-sh check-audit build

help: ## 列出全部目标
	@grep -hE '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

check: check-web check-exec check-backend check-sh check-audit ## 全量 CI 闸(提交前跑这个)

check-web: ## 前端:tokens 闸 + lint + 测试(含覆盖率阈值) + 发布构建
	cd web && npm run tokens:test
	cd web && npm run lint
	cd web && npm run test:cov
	cd web && npm run build

check-exec: ## AI 执行层:typecheck + lint + 测试(含覆盖率阈值)
	cd ai-exec && npm run typecheck
	cd ai-exec && npm run lint
	cd ai-exec && npm run test:cov

check-backend: ## 后端:gofmt + vet + build + test
	cd backend && test -z "$$(gofmt -l .)" || { gofmt -l .; exit 1; }
	cd backend && go vet ./...
	cd backend && go build ./...
	cd backend && go test ./... -count=1

check-sh: ## 全部受版本控制的 shell 脚本语法闸
	git ls-files -z '*.sh' | xargs -0 -r -n1 bash -n

check-audit: ## 生产依赖高危漏洞(与 CI 同口径)
	cd web && npm audit --omit=dev --audit-level=high
	cd ai-exec && npm audit --omit=dev --audit-level=high

build: ## 前端发布产物
	cd web && npm run build
