#!/bin/sh
set -eu

STORAGE_TOKEN=$(openssl rand -hex 32)
API_TOKEN=$(openssl rand -hex 32)
export STORAGE_TOKEN API_TOKEN

remove_containers() {
  if [ -n "$runner" ]; then docker rm -f "$runner" >/dev/null; runner=; fi
  if [ -n "$store" ]; then docker rm -f "$store" >/dev/null; store=; fi
}

runner= store= volume=
name=pi-check-$(openssl rand -hex 16)
network=$(docker network create --internal "$name")
trap 'remove_containers
      if [ -n "$volume" ]; then docker volume rm "$volume" >/dev/null; fi
      docker network rm "$network" >/dev/null' EXIT
trap 'exit 1' HUP INT TERM
volume=$(docker volume create)

ready() {
  docker exec "$1" node -e '
    for (let i = 0; i < 100; i++) {
      const res = await fetch(`http://127.0.0.1:${process.argv[1]}`, {signal: AbortSignal.timeout(500)}).catch(() => null);
      if (res?.status === 401) process.exit(0);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error("Expected 401 from " + process.argv[1]);' "$2"
}

start() {
  store=$(docker create --network "$network" --network-alias store \
    -e HOST=0.0.0.0 -e STORAGE_TOKEN -e DB_PATH=/data/pi.sqlite \
    -v "$volume:/data" pi-local node src/storage.ts)
  docker start "$store" >/dev/null
  ready "$store" 8787/v1/storage
  runner=$(docker create --network "$network" \
    -e HOST=0.0.0.0 -e STORAGE_TOKEN -e API_TOKEN -e STORAGE_URL=http://store:8787 pi-local)
  docker start "$runner" >/dev/null
  ready "$runner" 3000/requests/demo-1
}

request() {
  docker exec "$runner" node -e '
    const post = process.argv[1] === "POST";
    const url = "http://127.0.0.1:3000/requests" + (post ? "" : "/demo-1");
    const res = await fetch(url, {
      headers: {authorization: `Bearer ${process.env.API_TOKEN}`},
      method: process.argv[1], body: post ? JSON.stringify({requestId: "demo-1"}) : undefined,
      signal: AbortSignal.timeout(15000)
    });
    const record = await res.json();
    if (res.status !== 200 || record.status !== "done" || record.requestId !== "demo-1" || !Number.isSafeInteger(record.id))
      throw Error(`Unexpected submission (HTTP ${res.status})`);
    console.log(record.id);' "$1"
}

start
id=$(request POST)
remove_containers
start
test "$(request GET)" = "$id"
test "$(request POST)" = "$id"
echo "Recovered submission $id after replacing both containers; retry returned the same ID."
