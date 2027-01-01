#!/bin/sh
set -eu

runner_image=${1:-pi-local}
scores_image=${2:-}
STORAGE_TOKEN=$(openssl rand -hex 32)
API_TOKEN=$(openssl rand -hex 32)
export STORAGE_TOKEN API_TOKEN

remove_containers() {
  if [ -n "$runner" ]; then docker rm -f "$runner" >/dev/null; runner=; fi
  if [ -n "$store" ]; then docker rm -f "$store" >/dev/null; store=; fi
}

runner= store= volume= scores= socket_volume=
trap 'remove_containers
      if [ -n "$scores" ]; then docker rm -f "$scores" >/dev/null; fi
      if [ -n "$socket_volume" ]; then docker volume rm "$socket_volume" >/dev/null; fi
      if [ -n "$volume" ]; then docker volume rm "$volume" >/dev/null; fi' EXIT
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
  store=$(docker create --network none -e STORAGE_TOKEN -e DB_PATH=/data/pi.sqlite \
    -v "$volume:/data" "$runner_image" node src/storage.ts)
  docker start "$store" >/dev/null
  ready "$store" 8787/v1/storage
  runner=$(docker create --network "container:$store" -e STORAGE_TOKEN -e API_TOKEN "$@" "$runner_image")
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
if [ -n "$scores_image" ]; then
  socket_volume=$(docker volume create --driver=local --opt=type=tmpfs --opt=device=tmpfs \
    --opt=o=size=1m,uid=1000,gid=1000,mode=0700,nosuid,nodev,noexec)
  mount="type=volume,src=$socket_volume,dst=/run/pi-scores,volume-nocopy"
  export SCORES_SOCKET=/run/pi-scores/api.sock
  start --mount "$mount,readonly" -e SCORES_SOCKET
else
  start
fi
test "$(request GET)" = "$id"
test "$(request POST)" = "$id"
echo "Recovered submission $id after replacing both containers; retry returned the same ID."

[ -n "$scores_image" ] || exit 0
scores=$(docker create --network none --read-only --memory 64m --memory-swap 64m --cpus .25 \
  --cap-drop=ALL --security-opt=no-new-privileges:true \
  --mount "$mount" -e SCORES_SOCKET -e SCORES_TIMEZONE=America/New_York \
  -e STATPAD_API_KEY=synthetic-offline-key "$scores_image")

check_scores() {
  docker start "$scores" >/dev/null
  docker exec "$runner" node -e '
    import assert from "node:assert/strict";
    import {get} from "node:http";
    import {setTimeout as delay} from "node:timers/promises";
    const socketPath = process.env.SCORES_SOCKET;
    assert.equal(process.env.STATPAD_API_KEY, undefined);
    function request(path) {
      return new Promise((resolve, reject) => {
        get({socketPath, path, agent: false, signal: AbortSignal.timeout(5500)}, resolve).on("error", reject);
      });
    }
    for (let i = 0; ; i++) {
      const ready = await request("/ready").catch(error => {
        if (i >= 50 || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      });
      if (ready) {
        assert.equal(ready.statusCode, 204);
        ready.resume();
        break;
      }
      await delay(100);
    }
    const response = await request("/scores");
    assert.equal(response.statusCode, 200);
    let body = "";
    for await (const chunk of response) body += chunk;
    const board = JSON.parse(body);
    assert.equal(board.timezone, "America/New_York");
    assert.deepEqual(board.games, []);
    for (const league of [board.leagues.nba, board.leagues.nfl]) {
      assert.equal(league.state, "unavailable");
      assert.equal(league.checkedAt, null);
    }'
}

check_scores
docker kill --signal KILL "$scores" >/dev/null
check_scores
echo "Runner reached offline scores over the private socket before and after SIGKILL."
