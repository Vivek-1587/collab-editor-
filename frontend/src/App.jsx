import { useState, useMemo, useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import socket from "./socket";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { MonacoBinding } from "y-monaco";
import Editor from "@monaco-editor/react";
import "./App.css";

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

const languageTemplates = {
  python: "print('Welcome to Code Room')",
  javascript: "console.log('Welcome to Code Room');",
  java: "public class Main {\n  public static void main(String[] args) {\n    System.out.println(\"Welcome to Code Room\");\n  }\n}",
  cpp: "#include <iostream>\nusing namespace std;\n\nint main() {\n  cout << \"Welcome to Code Room\";\n  return 0;\n}",
  c: "#include <stdio.h>\n\nint main() {\n  printf(\"Welcome to Code Room\\n\");\n  return 0;\n}"
};

const languageLabels = {
  python: "Python",
  javascript: "JavaScript",
  java: "Java",
  cpp: "C++",
  c: "C"
};

function App() {
  const [roomId, setRoomId] = useState("");
  const [fileName, setFileName] = useState("main.py");
  const [language, setLanguage] = useState("python");
  const [code, setCode] = useState(languageTemplates.python);
  const [theme, setTheme] = useState("dark");
  const [terminalOutput, setTerminalOutput] = useState("Terminal ready...");
  const [chatMessage, setChatMessage] = useState("");
  const [chatMessages, setChatMessages] = useState([
    { user: "Vivek", text: "Check the function name once." }
  ]);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiMessages, setAiMessages] = useState([
    { user: "AI", text: "Ask for help with bugs, logic, or code review." }
  ]);
  const [aiLoading, setAiLoading] = useState(false);
  const [leftWidth, setLeftWidth] = useState(250);
  const [terminalHeight, setTerminalHeight] = useState(210);
  const [chatHeight, setChatHeight] = useState(360);

  const [activeUsers, setActiveUsers] = useState([]);
  const [username, setUsername] = useState(`Guest-${Math.floor(Math.random() * 1000)}`);
  const [joinedRoom, setJoinedRoom] = useState("");
  const editorRef = useRef(null);

  // ================= YJS & SOCKET =================
  useEffect(() => {
    socket.on("sync-room", (data) => {
      // Yjs handles code now, we only sync chat messages from custom socket
      if (data.messages) setChatMessages(data.messages);
      setTerminalOutput("Sync complete! Ready to collaborate.");
    });

    socket.on("room-users", (users) => {
      setActiveUsers(users);
    });

    socket.on("chat-message", (data) => {
      setChatMessages((prev) => [...prev, data]);
    });

    return () => {
      socket.off("sync-room");
      socket.off("room-users");
      socket.off("chat-message");
    };
  }, []);

  // ================= YJS COLLABORATION =================
  useEffect(() => {
    if (!joinedRoom || !editorRef.current) return;

    // 1. Create a new Yjs document
    const ydoc = new Y.Doc();

    // 2. Connect to the WebSocket provider on port 5000
    const provider = new WebsocketProvider(
      "ws://localhost:5000",
      joinedRoom,
      ydoc
    );

    // 3. Get the shared text object
    const ytext = ydoc.getText("monaco");

    // 4. Bind Yjs to the Monaco Editor
    const binding = new MonacoBinding(
      ytext,
      editorRef.current.getModel(),
      new Set([editorRef.current]),
      provider.awareness
    );

    // 5. Setup Live Cursors
    const cursorColor = "#" + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0');
    provider.awareness.setLocalStateField("user", {
      name: username,
      color: cursorColor
    });

    return () => {
      binding.destroy();
      provider.destroy();
      ydoc.destroy();
    };
  }, [joinedRoom, username]);

  useEffect(() => {
    socket.emit("send-message", "Hello Backend");
  }, []);

  // ================= EDITOR =================
  const editorOptions = useMemo(
    () => ({
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 14,
      scrollBeyondLastLine: false,
      wordWrap: "on",
      padding: { top: 16 }
    }),
    []
  );

  function handleCodeChange(value) {
    setCode(value || "");

    socket.emit("code-change", {
      roomId,
      code: value
    });
  }

  function startResize(type, event) {
    event.preventDefault();

    const startX = event.clientX;
    const startY = event.clientY;
    const startLeftWidth = leftWidth;
    const startTerminalHeight = terminalHeight;
    const startChatHeight = chatHeight;

    function handlePointerMove(moveEvent) {
      if (type === "left") {
        setLeftWidth(clamp(startLeftWidth + moveEvent.clientX - startX, 210, 360));
      }

      if (type === "terminal") {
        setTerminalHeight(
          clamp(startTerminalHeight + startY - moveEvent.clientY, 150, 420)
        );
      }

      if (type === "chat") {
        setChatHeight(clamp(startChatHeight + moveEvent.clientY - startY, 220, 620));
      }
    }

    function stopResize() {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", stopResize);
      document.body.classList.remove("is-resizing");
    }

    document.body.classList.add("is-resizing");
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", stopResize);
  }

  function createRoom() {
    const nextRoomId = `ROOM-${Math.random()
      .toString(36)
      .slice(2, 8)
      .toUpperCase()}`;
    setRoomId(nextRoomId);
    setTerminalOutput(`Created room ${nextRoomId}.`);
  }

  function joinRoom() {
    const cleanRoomId = roomId.trim();
    if (cleanRoomId) {
      socket.emit("join-room", { roomId: cleanRoomId, username });
      setJoinedRoom(cleanRoomId);
    }
    setTerminalOutput(
      cleanRoomId
        ? `Joined room ${cleanRoomId}. Syncing with backend...`
        : "Enter a room id before joining."
    );
  }

  function changeLanguage(event) {
    const nextLanguage = event.target.value;
    setLanguage(nextLanguage);
    setFileName(`main.${nextLanguage === "javascript" ? "js" : nextLanguage}`);
    setCode(languageTemplates[nextLanguage]);
    setTerminalOutput(`${languageLabels[nextLanguage]} selected.`);
  }

  async function runCode() {
    if (language === "javascript") {
      const logs = [];
      const originalLog = console.log;

      try {
        console.log = (...values) => {
          logs.push(values.map(String).join(" "));
        };

        // eslint-disable-next-line no-new-func
        const result = new Function(code)();
        if (result !== undefined) {
          logs.push(String(result));
        }

        setTerminalOutput(logs.length ? logs.join("\n") : "Code executed successfully.");
      } catch (error) {
        setTerminalOutput(`Error: ${error.message}`);
      } finally {
        console.log = originalLog;
      }
      return;
    }

    setTerminalOutput(`Running ${languageLabels[language]} code...`);
    try {
      const response = await fetch("http://localhost:5000/api/execute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, language })
      });

      const data = await response.json();
      if (response.ok) {
        setTerminalOutput(data.output || "Code executed successfully (no output).");
      } else {
        setTerminalOutput(`Error: ${data.error || "Failed to run code"}`);
      }
    } catch (error) {
      setTerminalOutput("Error connecting to backend execution runner.");
    }
  }

  function saveCode() {
    const extension = {
      python: "py",
      javascript: "js",
      java: "java",
      cpp: "cpp"
    }[language];
    const safeFileName = fileName.trim() || `main.${extension}`;
    const blob = new Blob([code], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = safeFileName;
    link.click();
    URL.revokeObjectURL(url);
    setTerminalOutput(`Saved ${safeFileName}.`);
  }

  function sendChatMessage() {
    const text = chatMessage.trim();
    if (!text) return;

    const msg = { user: username, text };

    setChatMessages((messages) => [...messages, msg]);
    socket.emit("chat-message", { roomId, ...msg });

    setChatMessage("");
  }

  async function askAi() {
    const text = aiPrompt.trim();
    if (!text) return;

    setAiMessages((messages) => [
      ...messages,
      { user: "You", text }
    ]);
    setAiPrompt("");
    setAiLoading(true);

    try {
      const response = await fetch("http://localhost:5000/api/ai", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          message: text,
          code,
          language
        })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "AI request failed");
      }

      setAiMessages((messages) => [
        ...messages,
        { user: "AI", text: data.reply }
      ]);
    } catch (error) {
      const message = error.message === "Failed to fetch"
        ? "Backend is not running. Start it with: cd C:\\collab-editor\\backend && npm start"
        : error.message;

      setAiMessages((messages) => [
        ...messages,
        { user: "AI", text: message }
      ]);
    } finally {
      setAiLoading(false);
    }
  }

  return (
    <div
      className={`workspace ${theme}`}
      style={{
        "--left-width": `${leftWidth}px`,
        "--terminal-height": `${terminalHeight}px`,
        "--chat-height": `${chatHeight}px`
      }}
    >
      <aside className="left-sidebar">
        <div className="brand">Code Room</div>

        <section className="sidebar-section room-section">
          <input
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="Your name"
            aria-label="username"
          />
          <input
            value={roomId}
            onChange={(event) => setRoomId(event.target.value)}
            placeholder="show room id or enter room id"
            aria-label="room id"
          />
          <button onClick={joinRoom}>join room</button>
          <button onClick={createRoom}>create room</button>
        </section>

        <section className="sidebar-section active-users">
          <h2>Active User(live)</h2>
          <div className="users-box">
            {activeUsers.map((user) => (
              <div className="user-row" key={user}>
                <span />
                {user}
              </div>
            ))}
          </div>
        </section>

        <section className="sidebar-section tools">
          <h2>Tools</h2>
          <button onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            theme
          </button>
          <button onClick={saveCode}>save code</button>
        </section>

        <button
          className="resize-handle resize-left"
          onPointerDown={(event) => startResize("left", event)}
          aria-label="resize left sidebar"
        />
      </aside>

      <main className="editor-column">
        <header className="editor-toolbar">
          <input
            value={fileName}
            onChange={(event) => setFileName(event.target.value)}
            aria-label="file name"
          />
          <select value={language} onChange={changeLanguage} aria-label="programming language">
            <option value="python">python</option>
            <option value="javascript">javascript</option>
            <option value="java">java</option>
            <option value="cpp">c++</option>
            <option value="c">c</option>
          </select>
          <button onClick={runCode}>run &gt;</button>
        </header>

        <section className="code-panel">
          <Editor
            height="100%"
            language={language}
            theme={theme === "dark" ? "vs-dark" : "light"}
            onMount={(editor, monaco) => {
              editorRef.current = editor;
            }}
            onChange={(newValue) => {
              setCode(newValue); // Keep local state updated for runCode
            }}
            options={{
              minimap: { enabled: false },
              fontSize: 14,
            }}
          />
        </section>

        <button
          className="resize-handle resize-terminal"
          onPointerDown={(event) => startResize("terminal", event)}
          aria-label="resize terminal"
        />

        <section className="terminal-panel">
          <div className="panel-title">Terminal</div>
          <pre>{terminalOutput}</pre>
        </section>
      </main>

      <aside className="right-sidebar">
        <section className="chat-panel">
          <h2>Team Chat</h2>
          <div className="messages">
            {chatMessages.map((message, index) => (
              <p key={`${message.user}-${message.text}-${index}`}>
                <strong>{message.user}:</strong> {message.text}
              </p>
            ))}
          </div>
          <div className="message-form">
            <input
              value={chatMessage}
              onChange={(event) => setChatMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") sendChatMessage();
              }}
              placeholder="type here..."
              aria-label="team chat message"
            />
            <button onClick={sendChatMessage}>send</button>
          </div>
        </section>

        <button
          className="resize-handle resize-chat"
          onPointerDown={(event) => startResize("chat", event)}
          aria-label="resize chat and AI panels"
        />

        <section className="ai-panel">
          <h2>AI Assistant</h2>
          <div className="messages">
            {aiMessages.map((message, index) => (
              <div key={`${message.user}-${message.text}-${index}`} className="ai-message-block" style={{ marginBottom: "16px" }}>
                <strong>{message.user}:</strong>
                {message.user === "AI" ? (
                  <ReactMarkdown>{message.text}</ReactMarkdown>
                ) : (
                  <p style={{ marginTop: "4px" }}>{message.text}</p>
                )}
              </div>
            ))}
          </div>
          <div className="message-form">
            <input
              value={aiPrompt}
              onChange={(event) => setAiPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") askAi();
              }}
              placeholder="type here..."
              aria-label="ask AI"
              disabled={aiLoading}
            />
            <button onClick={askAi} disabled={aiLoading}>
              {aiLoading ? "asking..." : "ask AI"}
            </button>
          </div>
        </section>
      </aside>
    </div>
  );
}

export default App;