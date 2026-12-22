UUID := tailscale-quick-toggle@mkcodergr.github.io
EXT_DIR := $(UUID)
SCHEMA_XML := schemas/org.gnome.shell.extensions.tailscale-quick-toggle.gschema.xml
DIST_DIR := dist
BUNDLE := $(DIST_DIR)/$(UUID).shell-extension.zip

.PHONY: check schema test pack install clean

schema:
	glib-compile-schemas --strict --dry-run $(EXT_DIR)/schemas/
	glib-compile-schemas $(EXT_DIR)/schemas/

check: schema
	@if command -v node >/dev/null 2>&1; then \
		node --input-type=module --check < $(EXT_DIR)/extension.js; \
		node --input-type=module --check < $(EXT_DIR)/prefs.js; \
		node --input-type=module --check < $(EXT_DIR)/quickSettings.js; \
		node --input-type=module --check < $(EXT_DIR)/tailscaleClient.js; \
		node --input-type=module --check < tests/tailscaleClient.test.js; \
		node -e "JSON.parse(require('fs').readFileSync('$(EXT_DIR)/metadata.json', 'utf8'))"; \
	fi
	$(MAKE) test

test:
	gjs -m tests/tailscaleClient.test.js

pack:
	mkdir -p $(DIST_DIR)
	cd $(EXT_DIR) && gnome-extensions pack --force \
		--out-dir=../$(DIST_DIR) \
		--extra-source=quickSettings.js \
		--extra-source=tailscaleClient.js \
		--schema=$(SCHEMA_XML) \
		.

install: pack
	gnome-extensions install --force $(BUNDLE)

clean:
	rm -rf $(DIST_DIR) $(EXT_DIR)/schemas/gschemas.compiled
