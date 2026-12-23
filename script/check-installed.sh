#!/usr/bin/env bash
# Packs the TypeScript SDK as npm would publish it, installs the tarball
# into an empty project outside the repository and checks it from there:
# the example type-checks against the installed types, and it runs against
# a stand-in with the installed code, as does the test of a folder that the
# sandbox's Go code packed. Run `npm ci` here first: the check
# uses this checkout's TypeScript and Node.js types, and nothing else is
# downloaded.
#
#   sdk/typescript/script/check-installed.sh
set -euo pipefail
cd "$(dirname "$0")/.."
sdk=$PWD
work=$(mktemp -d "${TMPDIR:-/tmp}/heaven-typescript-sdk.XXXXXX")
trap 'rm -rf "$work"' EXIT

echo "== pack and install"
npm pack --silent --pack-destination "$work" >/dev/null
mkdir -p "$work/app/node_modules/@types"
cd "$work/app"
printf '{"name":"consumer","private":true,"type":"module"}\n' >package.json
npm install --offline --no-audit --no-fund --loglevel=error "$work"/heavendotdev-sdk-*.tgz
ln -s "$sdk/node_modules/@types/node" node_modules/@types/node
[[ -f node_modules/@heavendotdev/sdk/dist/index.d.ts && ! -e node_modules/@heavendotdev/sdk/src ]] ||
    { echo "the package does not hold what it should"; exit 1; }

# The examples and the stand-in, importing the installed package.
sed 's#"\.\./src/index\.ts"#"@heavendotdev/sdk"#' "$sdk/examples/usage.ts" >usage.ts
sed 's#"\.\./src/index\.ts"#"@heavendotdev/sdk"#' "$sdk/examples/process.ts" >process.ts
sed 's#"\.\./src/index\.ts"#"@heavendotdev/sdk"#' "$sdk/examples/shared.ts" >shared.ts
sed 's#"\.\./src/index\.ts"#"@heavendotdev/sdk"#' "$sdk/test/server.ts" >server.ts
sed 's#"\.\./test/server\.ts"#"./server.ts"#' "$sdk/examples/run-against-fixtures.ts" >run.ts
cp "$sdk/test/go-folder.test.ts" "$sdk/test/go-folder.tar.gz" .
if grep -q '\.\./' usage.ts process.ts shared.ts server.ts run.ts || grep -q 'from "\.\./' go-folder.test.ts; then echo "an example still imports from the checkout"; exit 1; fi

echo "== type check against the installed types"
cat >tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "types": ["node"],
    "strict": true, "noEmit": true, "allowImportingTsExtensions": true, "verbatimModuleSyntax": true
  },
  "files": ["usage.ts", "process.ts", "shared.ts", "server.ts", "run.ts", "go-folder.test.ts"]
}
JSON
"$sdk/node_modules/.bin/tsc" -p tsconfig.json

echo "== the example and a folder from the sandbox's Go code, with the installed code"
node run.ts
node --test --test-reporter=dot go-folder.test.ts
echo "installed check: ok"
