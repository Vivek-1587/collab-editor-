require("dotenv").config();

const express = require("express");
const http = require("http");
const cors = require("cors");
const Groq = require("groq-sdk");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 5000;
const CLIENT_ORIGINS = (process.env.CLIENT_ORIGIN || "http://localhost:5173,http://127.0.0.1:5173")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const DEFAULT_CODE = `function hello() {
  console.log("Welcome to Collaborative Editor");
}`;

const app = express();
app.use(cors({ origin: CLIENT_ORIGINS }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: CLIENT_ORIGINS,
    methods: ["GET", "POST"]
  }
});

const rooms = new Map();

function createGroqClient() {
  if (!process.env.GROQ_API_KEY) {
    return null;
  }

  return new Groq({
    apiKey: process.env.GROQ_API_KEY
  });
}

function normalizeRoomId(roomId) {
  return String(roomId || "").trim().toUpperCase();
}

function getOrCreateRoom(roomId) {
  const id = normalizeRoomId(roomId);

  if (!id) {
    return null;
  }

  if (!rooms.has(id)) {
    rooms.set(id, {
      id,
      code: DEFAULT_CODE,
      users: new Map(),
      messages: []
    });
  }

  return rooms.get(id);
}

function serializeUsers(room) {
  return Array.from(room.users.values());
}

function broadcastRoomState(room) {
  io.to(room.id).emit("room-users", serializeUsers(room));
}

app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    service: "collab-editor-backend",
    socketUrl: `http://localhost:${PORT}`
  });
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/rooms", (req, res) => {
  const room = getOrCreateRoom(req.body.roomId);

  if (!room) {
    return res.status(400).json({ error: "roomId is required" });
  }

  return res.status(201).json({
    roomId: room.id,
    code: room.code,
    users: serializeUsers(room),
    messages: room.messages
  });
});

app.get("/rooms/:roomId", (req, res) => {
  const room = rooms.get(normalizeRoomId(req.params.roomId));

  if (!room) {
    return res.status(404).json({ error: "Room not found" });
  }

  return res.json({
    roomId: room.id,
    code: room.code,
    users: serializeUsers(room),
    messages: room.messages
  });
});

app.post("/api/ai", async (req, res) => {
  const groq = createGroqClient();

  if (!groq) {
    return res.status(500).json({
      error: "GROQ_API_KEY is missing. Add it to C:\\collab-editor\\backend\\.env"
    });
  }

  try {
    const message = String(req.body.message || "").trim();
    const code = String(req.body.code || "");
    const language = String(req.body.language || "text");

    if (!message) {
      return res.status(400).json({ error: "message is required" });
    }

    const completion = await groq.chat.completions.create({
      model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content:
            "You are an AI coding assistant inside a collaborative code editor. Help users debug, explain, improve, and write code. Keep answers clear and useful."
        },
        {
          role: "user",
          content: `Language: ${language}\n\nCurrent code:\n${code}\n\nQuestion:\n${message}`
        }
      ],
      temperature: 0.3
    });

    return res.json({
      reply: completion.choices?.[0]?.message?.content || "No reply returned."
    });
  } catch (error) {
    console.error("Groq AI error:", error);
    return res.status(500).json({
      error: "AI assistant failed. Check your Groq API key and model."
    });
  }
});

io.on("connection", (socket) => {
  console.log("User connected:", socket.id);

  socket.on("join-room", (payload, ack) => {
    const roomId = typeof payload === "string" ? payload : payload?.roomId;
    const username = typeof payload === "object" && payload?.username
      ? String(payload.username).trim()
      : `User-${socket.id.slice(0, 4)}`;
    const room = getOrCreateRoom(roomId);

    if (!room) {
      if (typeof ack === "function") {
        ack({ ok: false, error: "roomId is required" });
      }
      socket.emit("error-message", "roomId is required");
      return;
    }

    if (socket.data.roomId && socket.data.roomId !== room.id) {
      const previousRoom = rooms.get(socket.data.roomId);
      if (previousRoom) {
        previousRoom.users.delete(socket.id);
        socket.leave(previousRoom.id);
        broadcastRoomState(previousRoom);
      }
    }

    socket.join(room.id);
    socket.data.roomId = room.id;
    socket.data.username = username;
    room.users.set(socket.id, { id: socket.id, name: username });

    socket.emit("room-joined", {
      roomId: room.id,
      code: room.code,
      users: serializeUsers(room),
      messages: room.messages
    });
    socket.emit("receive-code", room.code);
    broadcastRoomState(room);

    if (typeof ack === "function") {
      ack({ ok: true, roomId: room.id });
    }
  });

  socket.on("code-change", ({ roomId, code } = {}) => {
    const room = getOrCreateRoom(roomId || socket.data.roomId);

    if (!room || typeof code !== "string") {
      return;
    }

    room.code = code;
    socket.to(room.id).emit("receive-code", code);
  });

  socket.on("send-message", ({ roomId, msg, text, user } = {}) => {
    const room = getOrCreateRoom(roomId || socket.data.roomId);
    const messageText = String(msg || text || "").trim();

    if (!room || !messageText) {
      return;
    }

    const message = {
      id: `${Date.now()}-${socket.id}`,
      user: user || socket.data.username || "Anonymous",
      text: messageText,
      createdAt: new Date().toISOString()
    };

    room.messages.push(message);
    room.messages = room.messages.slice(-100);
    io.to(room.id).emit("receive-message", message);
  });

  socket.on("cursor-move", (data = {}) => {
    const room = rooms.get(normalizeRoomId(data.roomId || socket.data.roomId));

    if (!room) {
      return;
    }

    socket.to(room.id).emit("cursor-update", {
      ...data,
      roomId: room.id,
      userId: socket.id,
      username: socket.data.username
    });
  });

  socket.on("disconnect", () => {
    const room = rooms.get(socket.data.roomId);

    if (room) {
      room.users.delete(socket.id);
      broadcastRoomState(room);
    }

    console.log("User disconnected:", socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
