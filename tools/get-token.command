#!/bin/bash
cd "$(dirname "$0")/.." || exit 1
node tools/get-token.mjs "$@"
echo
read -r -p "Tekan Enter untuk menutup..."
