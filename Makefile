# make start: asks for the platform (android, ios, both, none) and the relay's port, then starts the relay.
# Without questions: make start PLATFORM=android PORT=8787 OPEN_LAB=0   (LAB_URL=... opens another copy of the lab)
.PHONY: start test build smoke

# only what is given on the make command line (a PORT set in the shell for something else does not count)
ifeq ($(origin PORT),command line)
export RELAY_PORT := $(PORT)
endif
ifeq ($(origin PLATFORM),command line)
export RELAY_PLATFORM := $(PLATFORM)
endif
ifeq ($(origin OPEN_LAB),command line)
export OPEN_LAB
endif
ifeq ($(origin LAB_URL),command line)
export LAB_URL
endif

start:
	@node scripts/start.mjs

test:
	npm test

build:
	npm run build

smoke:
	npm run smoke
