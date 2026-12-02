const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const SIZE = 30;
const rooms = new Map();

function openingMoves() {
  const index = Math.floor(SIZE / 2) * SIZE + Math.floor(SIZE / 2);
  return [{ index, player: "O" }];
}

function openingBoard(moves) {
  const board = Array(SIZE * SIZE).fill(null);
  for (const move of moves) board[move.index] = move.player;
  return board;
}

function randomId(length = 24) {
  return crypto.randomBytes(length).toString("hex");
}

function roomCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));
  return code;
}

function createRoom() {
  const code = roomCode();
  const moves = openingMoves();
  const room = {
    code,
    board: openingBoard(moves),
    moves,
    current: "X",
    status: "waiting",
    winner: null,
    players: { X: randomId(), O: null },
    rematch: new Set(),
    subscribers: new Set(),
  };
  rooms.set(code, room);
  return room;
}

function publicState(room, token) {
  let you = null;
  if (room.players.X === token) you = "X";
  if (room.players.O === token) you = "O";
  return {
    board: room.board,
    current: room.current,
    status: room.status,
    winner: room.winner,
    canUndo: room.status !== "waiting" && room.moves.length > 0,
    rematchRequestedByYou: room.rematch.has(getPlayer(room, token)),
    you,
  };
}

function broadcast(room) {
  for (const subscriber of room.subscribers) {
    const state = publicState(room, subscriber.token);
    subscriber.response.write(`data: ${JSON.stringify(state)}\n\n`);
  }
}

function findWinner(board, index) {
  const symbol = board[index];
  if (!symbol) return false;
  const row = Math.floor(index / SIZE);
  const col = index % SIZE;
  const directions = [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, -1],
  ];
  for (const [dr, dc] of directions) {
    let count = 1;
    for (const sign of [-1, 1]) {
      let r = row + dr * sign;
      let c = col + dc * sign;
      while (
        r >= 0 &&
        r < SIZE &&
        c >= 0 &&
        c < SIZE &&
        board[r * SIZE + c] === symbol
      ) {
        count++;
        r += dr * sign;
        c += dc * sign;
      }
    }
    if (count >= 5) return true;
  }
  return false;
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  response.end(body);
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10000) {
        reject(new Error("Request too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
  });
}

function getPlayer(room, token) {
  if (room.players.X === token) return "X";
  if (room.players.O === token) return "O";
  return null;
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    });
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/") {
    fs.readFile(path.join(__dirname, "index.html"), (error, data) => {
      if (error)
        return sendJson(response, 500, { error: "Không thể tải trang" });
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(data);
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/rooms") {
    const room = createRoom();
    sendJson(response, 201, { room: room.code, token: room.players.X });
    return;
  }

  const joinMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/join$/);
  if (request.method === "POST" && joinMatch) {
    const room = rooms.get(joinMatch[1]);
    if (!room)
      return sendJson(response, 404, { error: "Không tìm thấy phòng" });
    if (!room.players.O) room.players.O = randomId();
    if (room.players.O) room.status = "playing";
    sendJson(response, 200, { room: room.code, token: room.players.O });
    broadcast(room);
    return;
  }

  const streamMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/stream$/);
  if (request.method === "GET" && streamMatch) {
    const room = rooms.get(streamMatch[1]);
    const token = url.searchParams.get("token");
    if (!room || !getPlayer(room, token)) {
      return sendJson(response, 404, {
        error: "Phòng hoặc người chơi không tồn tại",
      });
    }
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    response.write(`data: ${JSON.stringify(publicState(room, token))}\n\n`);
    const subscriber = { token, response };
    room.subscribers.add(subscriber);
    request.on("close", () => room.subscribers.delete(subscriber));
    const keepAlive = setInterval(
      () => response.write(": keep-alive\n\n"),
      15000,
    );
    request.on("close", () => clearInterval(keepAlive));
    return;
  }

  const moveMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/move$/);
  if (request.method === "POST" && moveMatch) {
    try {
      const room = rooms.get(moveMatch[1]);
      if (!room)
        return sendJson(response, 404, { error: "Không tìm thấy phòng" });
      const body = await readJson(request);
      const player = getPlayer(room, body.token);
      if (!player)
        return sendJson(response, 403, { error: "Người chơi không hợp lệ" });
      if (room.status !== "playing")
        return sendJson(response, 400, { error: "Trận đấu chưa bắt đầu" });
      if (room.current !== player)
        return sendJson(response, 400, { error: "Chưa đến lượt của bạn" });
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0 || index >= room.board.length)
        return sendJson(response, 400, { error: "Nước đi không hợp lệ" });
      if (room.board[index])
        return sendJson(response, 400, { error: "Ô đã có quân" });

      room.board[index] = player;
      room.moves.push({ index, player });
      if (findWinner(room.board, index)) {
        room.status = "won";
        room.winner = player;
      } else if (room.board.every(Boolean)) {
        room.status = "draw";
      } else {
        room.current = player === "X" ? "O" : "X";
      }
      broadcast(room);
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  const undoMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/undo$/);
  if (request.method === "POST" && undoMatch) {
    try {
      const room = rooms.get(undoMatch[1]);
      if (!room)
        return sendJson(response, 404, { error: "Không tìm thấy phòng" });
      const body = await readJson(request);
      if (!getPlayer(room, body.token))
        return sendJson(response, 403, { error: "Người chơi không hợp lệ" });
      if (room.status === "waiting")
        return sendJson(response, 400, { error: "Trận đấu chưa bắt đầu" });
      const lastMove = room.moves.pop();
      if (!lastMove)
        return sendJson(response, 400, {
          error: "Không còn nước đi để hoàn tác",
        });

      room.board[lastMove.index] = null;
      room.current = lastMove.player;
      room.status = "playing";
      room.winner = null;
      room.rematch.clear();
      broadcast(room);
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  const rematchMatch = url.pathname.match(
    /^\/api\/rooms\/([A-Z0-9]+)\/rematch$/,
  );
  if (request.method === "POST" && rematchMatch) {
    try {
      const room = rooms.get(rematchMatch[1]);
      if (!room)
        return sendJson(response, 404, { error: "Không tìm thấy phòng" });
      const body = await readJson(request);
      const player = getPlayer(room, body.token);
      if (!player)
        return sendJson(response, 403, { error: "Người chơi không hợp lệ" });
      room.rematch.add(player);
      if (room.rematch.size === 2) {
        room.moves = openingMoves();
        room.board = openingBoard(room.moves);
        room.current = "X";
        room.status = "playing";
        room.winner = null;
        room.rematch.clear();
      }
      broadcast(room);
      sendJson(response, 200, { ok: true });
    } catch (error) {
      sendJson(response, 400, { error: error.message });
    }
    return;
  }

  sendJson(response, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Caro server dang chay tai http://localhost:${PORT}`);
});
