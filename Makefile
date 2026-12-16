PI_AGENT_DIR ?= $(HOME)/.pi/agent
PI_EXTENSIONS_DIR ?= $(PI_AGENT_DIR)/extensions

.DEFAULT_GOAL := help

.PHONY: help apply verify-apply check

help:
	@echo "make apply         Link the mutable checkout into $(PI_EXTENSIONS_DIR)"
	@echo "make verify-apply  Verify the local extension link"
	@echo "make check         Run tests, typechecking, and package checks"

# The workspace supplies its reviewed planner for digest-bound runs only.
.PHONY: apply-plan
export PI_EXTENSIONS_DIR
ifeq ($(origin EXPECT_PLAN_SHA256),undefined)
apply:
	mkdir -p "$(PI_EXTENSIONS_DIR)"
	ln -sfn "$(CURDIR)" "$(PI_EXTENSIONS_DIR)/model-tier-router"
	$(MAKE) verify-apply
	@echo "Restart Pi to discover the newly linked extension."
else
export EXPECT_PLAN_SHA256
apply: run-planned-install
	@$(MAKE) verify-apply
endif

.PHONY: run-planned-install
apply-plan run-planned-install:
	@python3 "$${WORKSPACE_LINK_PLANNER:?workspace link planner required}" $(if $(filter apply-plan,$@),apply-plan,apply) pi-skill-model-router \
		PI_EXTENSIONS_DIR:model-tier-router:.

verify-apply:
	test "$$(readlink "$(PI_EXTENSIONS_DIR)/model-tier-router")" = "$(CURDIR)"

check:
	npm run check
