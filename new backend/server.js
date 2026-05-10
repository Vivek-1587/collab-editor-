require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const Groq = require("groq-sdk");
const WebSocket = require("ws");
const Y = require("yjs");
const { setupWSConnection, setPersistence } = require("y-websocket/bin/utils");
const { LeveldbPersistence } = require("y-leveldb");
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);

// ----- YJS WITH PERSISTENCE -----
const ldb = new LeveldbPersistence("./yjs-db");
setPersistence({
  bindState: async (docName, ydoc) => {
    const persistedYdoc = await ldb.getYDoc(docName);
    const newUpdates = Y.encodeStateAsUpdate(ydoc);
    ldb.storeUpdate(docName, newUpdates);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(persistedYdoc));
    ydoc.on("update", (update) => {
      ldb.storeUpdate(docName, update);
    });
  },
  writeState: async (docName, ydoc) => {
    return new Promise((resolve) => resolve());
  }
});

const wss = new WebSocket.Server({ noServer: true });

server.on("upgrade", (request, socket, head) => {
  // Let Socket.io handle its own upgrades
  if (request.url.startsWith("/socket.io/")) return;
  
  // Pass everything else to Yjs WebSocket Server
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request);
  });
});

wss.on("connection", setupWSConnection);

// ----- ROOMS, ACTIVE USERS, CHAT PERSISTENCE -----
const io = new Server(server, { cors: { origin: "*" } });
const rooms = new Map();

function getOrCreateRoom(roomId) {
    if (!rooms.has(roomId)) {
        rooms.set(roomId, { messages: [], users: [] });
    }
    return rooms.get(roomId);
}

io.on("connection", (socket) => {
    socket.on("join-room", (payload) => {
        const roomId = typeof payload === "string" ? payload : payload.roomId;
        const username = typeof payload === "object" && payload.username ? payload.username : `Guest-${socket.id.slice(0, 4)}`;

        if (!roomId) return;

        if (socket.data.roomId) {
            const oldRoom = rooms.get(socket.data.roomId);
            if (oldRoom) {
                oldRoom.users = oldRoom.users.filter(u => u.id !== socket.id);
                socket.leave(socket.data.roomId);
                io.to(socket.data.roomId).emit("room-users", oldRoom.users.map(u => u.name));
            }
        }

        socket.join(roomId);
        socket.data.roomId = roomId;
        socket.data.username = username;

        const room = getOrCreateRoom(roomId);
        room.users.push({ id: socket.id, name: username });

        // Send chat history persistence
        socket.emit("sync-room", { messages: room.messages });
        io.to(roomId).emit("room-users", room.users.map(u => u.name));
    });

    socket.on("chat-message", (data) => {
        const room = rooms.get(data.roomId);
        if (room) {
            room.messages.push(data);
            if (room.messages.length > 100) room.messages.shift();
            socket.to(data.roomId).emit("chat-message", data);
        }
    });

    socket.on("disconnect", () => {
        const roomId = socket.data.roomId;
        if (roomId) {
            const room = rooms.get(roomId);
            if (room) {
                room.users = room.users.filter(u => u.id !== socket.id);
                io.to(roomId).emit("room-users", room.users.map(u => u.name));
            }
        }
    });
});

// ----- REAL LOCAL EXECUTION ENGINE -----
const TEMP_DIR = path.join(__dirname, "temp");
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR);

app.post("/api/execute", (req, res) => {
    const { code, language } = req.body;
    if (!code || !language) return res.status(400).json({ error: "Missing required fields" });

    const fileId = Math.random().toString(36).substring(7);
    let filePath, command;

    if (language === "python") {
        filePath = path.join(TEMP_DIR, `${fileId}.py`);
        fs.writeFileSync(filePath, code);
        command = `python "${filePath}"`;
    } else if (language === "c") {
        filePath = path.join(TEMP_DIR, `${fileId}.c`);
        const outPath = path.join(TEMP_DIR, `${fileId}.exe`);
        fs.writeFileSync(filePath, code);
        command = `gcc "${filePath}" -o "${outPath}" && "${outPath}"`;
    } else if (language === "cpp") {
        filePath = path.join(TEMP_DIR, `${fileId}.cpp`);
        const outPath = path.join(TEMP_DIR, `${fileId}.exe`);
        fs.writeFileSync(filePath, code);
        command = `g++ "${filePath}" -o "${outPath}" && "${outPath}"`;
    } else if (language === "java") {
        filePath = path.join(TEMP_DIR, "Main.java");
        fs.writeFileSync(filePath, code);
        command = `javac "${filePath}" && java -cp "${TEMP_DIR}" Main`;
    } else {
        return res.status(400).json({ error: "Language not supported" });
    }

    exec(command, { timeout: 10000 }, (error, stdout, stderr) => {
        // Cleanup temp files safely ignoring errors
        fs.readdir(TEMP_DIR, (err, files) => {
            if (!err) {
                files.forEach(f => {
                    try { fs.unlinkSync(path.join(TEMP_DIR, f)); } catch(e){}
                });
            }
        });

        if (error) {
            return res.json({ output: stderr || error.message });
        }
        res.json({ output: stdout });
    });
});

app.post("/api/ai", async (req, res) => {
    try {
        const { message, code, language } = req.body;
        if (!message) return res.status(400).json({ error: "message is required" });

        const completion = await groq.chat.completions.create({
            model: "llama-3.3-70b-versatile",
            messages: [
                {
                    role: "system",
                    content: "You are an AI coding assistant inside a collaborative code editor. Help users debug, explain, improve, and write code. Keep answers clear and useful."
                },
                {
                    role: "user",
                    content: `Language: ${language}\n\nCurrent code:\n${code}\n\nQuestion:\n${message}`
                }
            ],
            temperature: 0.3
        });

        res.json({ reply: completion.choices?.[0]?.message?.content || "No reply returned." });
    } catch (error) {
        console.error("Groq AI error:", error);
        res.status(500).json({ error: "AI assistant failed." });
    }
});

app.get("/", (req, res) => res.send("Backend Running"));

server.listen(5000, () => {
    console.log("Server running on port 5000 (HTTP, Socket.io, and Yjs WebSockets)");
});