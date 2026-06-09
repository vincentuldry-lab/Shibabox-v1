
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import crypto from "crypto";
import cookieSession from "cookie-session";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, "db.json");

app.use(express.json({limit:"5mb"}));
app.use(cookieSession({
  name:"shibabox_session",
  keys:[process.env.SESSION_SECRET || "change_me_secret"],
  maxAge:30*24*60*60*1000
}));

function readDb(){
  if(!fs.existsSync(DB_PATH)) return {users:{}, globalDrops:[]};
  const db = JSON.parse(fs.readFileSync(DB_PATH,"utf8"));
  db.users = db.users || {};
  db.globalDrops = db.globalDrops || [];
  return db;
}
function writeDb(db){
  fs.writeFileSync(DB_PATH, JSON.stringify(db,null,2));
}
function hashPassword(password, salt){
  return crypto.createHash("sha256").update(password + salt).digest("hex");
}
function defaultState(){
  return {
    coins:0,
    inventory:[],
    stats:{opened:0,m5:false,m20:false,rare:false,shiny:false},
    freeCrates:0,
    watchMinutes:0,
    lastDailyAt:0,
    battle:{daily:0,weekly:0,monthly:0,total:0,history:[]}
  };
}
function normalizeUser(user){
  user.state = user.state || defaultState();
  user.state.coins = typeof user.state.coins === "number" ? user.state.coins : 0;
  user.state.inventory = Array.isArray(user.state.inventory) ? user.state.inventory : [];
  user.state.stats = user.state.stats || {opened:0,m5:false,m20:false,rare:false,shiny:false};
  user.state.freeCrates = typeof user.state.freeCrates === "number" ? user.state.freeCrates : 0;
  user.state.watchMinutes = typeof user.state.watchMinutes === "number" ? user.state.watchMinutes : 0;
  user.state.lastDailyAt = typeof user.state.lastDailyAt === "number" ? user.state.lastDailyAt : 0;
  user.state.battle = user.state.battle || {daily:0,weekly:0,monthly:0,total:0,history:[]};
  user.state.battle.history = Array.isArray(user.state.battle.history) ? user.state.battle.history : [];
  return user;
}
function safeUser(user){
  normalizeUser(user);
  return {
    username:user.username,
    state:user.state,
    createdAt:user.createdAt
  };
}
function scoreOfState(state){
  const points = {LEGENDARY:1000, EPIC:500, RARE:100, COMMON:50, UNCOMMON:20};
  return (state.inventory || []).reduce((s,i)=>s+(points[i.rarity]||0)+(i.shiny?2000:0),0);
}
function getLoggedUser(req, db){
  if(!req.session.username) return null;
  const user = db.users[req.session.username];
  if(!user) return null;
  return normalizeUser(user);
}

app.post("/api/register", (req,res)=>{
  const username = String(req.body.username || "").trim().slice(0,24);
  const password = String(req.body.password || "");
  if(username.length < 3) return res.json({ok:false,error:"Pseudo trop court."});
  if(password.length < 4) return res.json({ok:false,error:"Mot de passe trop court."});

  const key = username.toLowerCase();
  const db = readDb();
  if(db.users[key]) return res.json({ok:false,error:"Ce pseudo existe déjà."});

  const salt = crypto.randomBytes(16).toString("hex");
  db.users[key] = {
    username,
    salt,
    passwordHash:hashPassword(password,salt),
    createdAt:new Date().toISOString(),
    state:defaultState()
  };
  writeDb(db);
  req.session.username = key;
  res.json({ok:true,user:safeUser(db.users[key])});
});

app.post("/api/login", (req,res)=>{
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const db = readDb();
  const user = db.users[username];
  if(!user) return res.json({ok:false,error:"Compte introuvable."});
  if(hashPassword(password,user.salt) !== user.passwordHash) return res.json({ok:false,error:"Mot de passe incorrect."});
  req.session.username = username;
  res.json({ok:true,user:safeUser(user)});
});

app.post("/api/logout", (req,res)=>{
  req.session = null;
  res.json({ok:true});
});

app.get("/api/me", (req,res)=>{
  const db = readDb();
  const user = getLoggedUser(req, db);
  if(!user) return res.json({ok:false});
  writeDb(db);
  res.json({ok:true,user:safeUser(user)});
});

app.post("/api/save", (req,res)=>{
  const db = readDb();
  const user = getLoggedUser(req, db);
  if(!user) return res.status(401).json({ok:false,error:"Non connecté."});

  const incoming = req.body.state || {};
  normalizeUser(user);

  // Save game fields, but keep server-controlled daily/battle if absent.
  user.state.coins = typeof incoming.coins === "number" ? incoming.coins : user.state.coins;
  const oldInvLen = Array.isArray(user.state.inventory) ? user.state.inventory.length : 0;
  const newInventory = Array.isArray(incoming.inventory) ? incoming.inventory : user.state.inventory;
  if(Array.isArray(newInventory) && newInventory.length > oldInvLen){
    const added = newInventory.slice(oldInvLen);
    for(const drop of added){
      db.globalDrops.unshift({
        username:user.username,
        drop,
        time:Date.now()
      });
    }
    db.globalDrops = db.globalDrops.slice(0,50);
  }
  user.state.inventory = newInventory;
  user.state.stats = incoming.stats || user.state.stats;
  user.state.freeCrates = typeof incoming.freeCrates === "number" ? incoming.freeCrates : user.state.freeCrates;
  user.state.watchMinutes = typeof incoming.watchMinutes === "number" ? incoming.watchMinutes : user.state.watchMinutes;
  user.updatedAt = new Date().toISOString();

  writeDb(db);
  res.json({ok:true,user:safeUser(user)});
});

app.post("/api/daily", (req,res)=>{
  const db = readDb();
  const user = getLoggedUser(req, db);
  if(!user) return res.status(401).json({ok:false,error:"Non connecté."});
  normalizeUser(user);

  const now = Date.now();
  const last = user.state.lastDailyAt || 0;
  const wait = 24*60*60*1000;
  if(now - last < wait){
    return res.json({ok:false,error:"Daily déjà pris.", remainingMs: wait - (now-last), user:safeUser(user)});
  }

  user.state.lastDailyAt = now;
  user.state.coins += 1;
  writeDb(db);
  res.json({ok:true, reward:1, user:safeUser(user)});
});

app.post("/api/battle", (req,res)=>{
  const db = readDb();
  const user = getLoggedUser(req, db);
  if(!user) return res.status(401).json({ok:false,error:"Non connecté."});
  normalizeUser(user);

  if(user.state.coins < 1){
    return res.json({ok:false,error:"Pas assez de coins.", user:safeUser(user)});
  }

  user.state.coins -= 1;
  const win = Math.random() < 0.5;
  if(win){
    user.state.coins += 2;
    user.state.battle.daily += 1;
    user.state.battle.weekly += 1;
    user.state.battle.monthly += 1;
    user.state.battle.total += 1;
  }

  const opponent = "Adversaire";
  user.state.battle.history.unshift({
    win, opponent, date:Date.now(), result: win ? "+1 coin net" : "-1 coin"
  });
  user.state.battle.history = user.state.battle.history.slice(0,30);

  writeDb(db);
  res.json({ok:true, win, opponent, user:safeUser(user)});
});

app.get("/api/leaderboard", (req,res)=>{
  const mode = String(req.query.mode || "score");
  const db = readDb();
  const rows = Object.values(db.users).map(u=>{
    normalizeUser(u);
    const state = u.state;
    let value = scoreOfState(state);
    if(mode === "daily") value = state.battle?.daily || 0;
    if(mode === "weekly") value = state.battle?.weekly || 0;
    if(mode === "monthly") value = state.battle?.monthly || 0;
    return { username:u.username, value };
  }).sort((a,b)=>b.value-a.value).slice(0,20);

  res.json({ok:true, mode, rows});
});


app.get("/api/recent-drops", (req,res)=>{
  const db = readDb();
  res.json({ok:true, drops:(db.globalDrops || []).slice(0,30)});
});

app.get("/api/health", (req,res)=>res.json({ok:true}));

app.use(express.static(path.join(__dirname, "public")));
app.get("*", (req,res)=>{
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, ()=>{
  console.log(`ShibaBox V14 running on port ${PORT}`);
});
