const http = require('http');
const { WebSocketServer } = require('ws');
const fs   = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  const file = path.join(__dirname, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
const rooms = {};

function makeCode() { return Math.random().toString(36).substr(2,5).toUpperCase(); }

const FW=1200, FH=700;
const GOAL_Y1=275, GOAL_Y2=425;
const FL=60, FR=1140, FT=60, FB=640;
const BALL_R=11, P_R=16, FRIC=0.92;

const ALL_TEAMS=['real','barca','city','bayern','psg'];
function pickMystery() {
  const s=[...ALL_TEAMS].sort(()=>Math.random()-0.5);
  return [s[0],s[1]];
}

const FORM=[
  [{x:90,y:350},{x:230,y:210},{x:230,y:490},{x:420,y:190},{x:420,y:510}],
  [{x:1110,y:350},{x:970,y:210},{x:970,y:490},{x:780,y:190},{x:780,y:510}],
];
const ROLES=['gk','def','def','fwd','fwd'];

function makeState(teams){
  const players=[];
  for(let s=0;s<2;s++) for(let i=0;i<5;i++){
    const f=FORM[s][i];
    players.push({id:s*5+i,side:s,role:ROLES[i],
      x:f.x,y:f.y,hx:f.x,hy:f.y,vx:0,vy:0,
      spd:i===0?3.2:i<3?4.0:5.2});
  }
  return {
    ball:{x:FW/2,y:FH/2,vx:1,vy:0},
    players, score:[0,0], time:5400, ticks:0,
    phase:'playing', gpause:0, teams,
  };
}

function resetPositions(g){
  g.ball={x:FW/2,y:FH/2,vx:0,vy:0};
  for(let s=0;s<2;s++) for(let i=0;i<5;i++){
    const p=g.players[s*5+i], f=FORM[s][i];
    p.x=f.x;p.y=f.y;p.vx=0;p.vy=0;
  }
}

function aiMove(p, g, humanSides){
  if(humanSides.includes(p.side)) return;
  const b=g.ball;
  let tx=p.hx, ty=p.hy;
  const ourHalf = p.side===0 ? b.x<FW/2+120 : b.x>FW/2-120;
  const ballDist = Math.hypot(p.x-b.x, p.y-b.y);

  if(p.role==='gk'){
    tx=p.hx;
    ty=Math.max(GOAL_Y1+25, Math.min(GOAL_Y2-25, b.y));
    if(ballDist<130){tx=b.x;ty=b.y;}
  } else if(p.role==='def'){
    if(ourHalf){tx=b.x+(p.side===0?-60:60); ty=b.y+(p.hy-FH/2)*0.35;}
    else{tx=p.hx;ty=p.hy;}
  } else {
    if(!ourHalf||ballDist<180){
      tx=b.x+(p.side===0?40:-40);
      ty=b.y+(p.hy-FH/2)*0.25;
    } else {
      tx=p.side===0?FR-150:FL+150;
      ty=p.hy+Math.sin(g.ticks*0.025+p.id)*50;
    }
  }
  const dx=tx-p.x, dy=ty-p.y, d=Math.hypot(dx,dy);
  if(d>3){const spd=p.spd*0.68; p.x+=dx/d*spd; p.y+=dy/d*spd;}
}

function tick(room){
  const g=room.state;
  if(!g) return;

  if(g.phase==='gpause'){
    g.gpause--;
    if(g.gpause<=0){g.phase='playing';resetPositions(g);}
    broadcast(room,{type:'state',s:pack(g)});
    return;
  }
  if(g.phase!=='playing') return;

  g.ticks++;
  if(g.ticks%11===0 && g.time>0) g.time--;
  if(g.time<=0){
    g.phase='ended';
    broadcast(room,{type:'ended',score:g.score,teams:g.teams});
    clearInterval(room.interval);
    return;
  }

  // Human input
  [0,1].forEach(side=>{
    const inp=room.inputs[side];
    if(!inp||!room.humanSides.includes(side)) return;
    let cp=null,cd=9999;
    g.players.forEach(p=>{
      if(p.side!==side) return;
      const d=Math.hypot(p.x-g.ball.x,p.y-g.ball.y);
      if(d<cd){cd=d;cp=p;}
    });
    if(!cp) return;
    if(inp.u) cp.vy-=cp.spd*0.38;
    if(inp.d) cp.vy+=cp.spd*0.38;
    if(inp.l) cp.vx-=cp.spd*0.38;
    if(inp.r) cp.vx+=cp.spd*0.38;
    cp.vx*=0.72; cp.vy*=0.72;
    cp.x+=cp.vx; cp.y+=cp.vy;
  });

  // AI
  g.players.forEach(p=>aiMove(p,g,room.humanSides));

  // Clamp
  g.players.forEach(p=>{
    p.x=Math.max(FL+P_R,Math.min(FR-P_R,p.x));
    p.y=Math.max(FT+P_R,Math.min(FB-P_R,p.y));
  });

  // Ball
  const b=g.ball;
  b.x+=b.vx; b.y+=b.vy;
  b.vx*=FRIC; b.vy*=FRIC;
  if(Math.abs(b.vx)<0.04) b.vx=0;
  if(Math.abs(b.vy)<0.04) b.vy=0;

  // Walls
  if(b.y-BALL_R<FT){b.y=FT+BALL_R;b.vy*=-0.6;}
  if(b.y+BALL_R>FB){b.y=FB-BALL_R;b.vy*=-0.6;}
  if(b.x-BALL_R<FL&&!(b.y>GOAL_Y1&&b.y<GOAL_Y2)){b.x=FL+BALL_R;b.vx*=-0.6;}
  if(b.x+BALL_R>FR&&!(b.y>GOAL_Y1&&b.y<GOAL_Y2)){b.x=FR-BALL_R;b.vx*=-0.6;}

  // Goals
  if(b.x-BALL_R<24&&b.y>GOAL_Y1&&b.y<GOAL_Y2){
    g.score[1]++;g.phase='gpause';g.gpause=150;
    broadcast(room,{type:'goal',side:1,score:g.score}); return;
  }
  if(b.x+BALL_R>FW-24&&b.y>GOAL_Y1&&b.y<GOAL_Y2){
    g.score[0]++;g.phase='gpause';g.gpause=150;
    broadcast(room,{type:'goal',side:0,score:g.score}); return;
  }
  if(b.x<-20){b.x=100;b.y=FH/2;b.vx=3;b.vy=0;}
  if(b.x>FW+20){b.x=FW-100;b.y=FH/2;b.vx=-3;b.vy=0;}

  // Player-ball
  g.players.forEach(p=>{
    const dx=p.x-b.x, dy=p.y-b.y;
    const dist=Math.hypot(dx,dy);
    if(dist<P_R+BALL_R+1){
      const ang=Math.atan2(dy,dx);
      if(room.humanSides.includes(p.side)){
        // Human touch: deflect only, kick done via click
        b.vx=-Math.cos(ang)*5*(0.8+Math.random()*0.4);
        b.vy=-Math.sin(ang)*5*(0.8+Math.random()*0.4);
      } else {
        // AI: aim toward goal
        const gx=p.side===0?FR+60:FL-60;
        const ga=Math.atan2(FH/2-b.y,gx-b.x);
        const spread=(Math.random()-0.5)*0.5;
        const pwr=4+Math.random()*5;
        b.vx=Math.cos(ga+spread)*pwr;
        b.vy=Math.sin(ga+spread)*pwr;
      }
    }
  });

  broadcast(room,{type:'state',s:pack(g)});
}

function pack(g){
  return {
    b:{x:Math.round(g.ball.x),y:Math.round(g.ball.y)},
    sc:g.score, t:g.time, ph:g.phase,
    p:g.players.map(p=>({id:p.id,s:p.side,r:p.role,x:Math.round(p.x),y:Math.round(p.y)})),
  };
}

function broadcast(room, msg){
  const d=JSON.stringify(msg);
  Object.values(room.ws).forEach(w=>{ if(w.readyState===1) w.send(d); });
}

wss.on('connection', ws=>{
  let room=null, myKey=null, mySide=-1;

  ws.on('message', raw=>{
    let msg; try{msg=JSON.parse(raw);}catch{return;}

    if(msg.type==='create'){
      const code=makeCode();
      const teams=msg.mysterious?pickMystery():[msg.team,null];
      rooms[code]={code,ws:{},inputs:{0:null,1:null},humanSides:[0],
        state:null,interval:null,teams,mysterious:!!msg.mysterious,count:1};
      room=rooms[code]; myKey='h'; mySide=0;
      room.ws.h=ws;
      ws.send(JSON.stringify({type:'created',code,side:0,team:teams[0],mysterious:room.mysterious}));
    }

    else if(msg.type==='join'){
      const r=rooms[msg.code];
      if(!r) return ws.send(JSON.stringify({type:'error',msg:'Комната не найдена'}));
      if(r.count>=2) return ws.send(JSON.stringify({type:'error',msg:'Комната заполнена'}));
      if(!r.mysterious&&msg.team) r.teams[1]=msg.team;
      room=r; myKey='g'; mySide=1; r.count=2;
      r.ws.g=ws;
      r.humanSides=[0,1];
      r.inputs={0:{u:false,d:false,l:false,r:false},1:{u:false,d:false,l:false,r:false}};
      const g=makeState(r.teams);
      r.state=g;
      Object.entries(r.ws).forEach(([k,w])=>{
        w.send(JSON.stringify({type:'start',side:k==='h'?0:1,teams:r.teams,mysterious:r.mysterious}));
      });
      r.interval=setInterval(()=>tick(r),1000/60);
    }

    else if(msg.type==='input'){
      if(room&&room.inputs[mySide]!==undefined)
        room.inputs[mySide]={u:!!msg.u,d:!!msg.d,l:!!msg.l,r:!!msg.r};
    }

    else if(msg.type==='kick'){
      if(!room||!room.state) return;
      const g=room.state, b=g.ball;
      let cp=null,cd=9999;
      g.players.forEach(p=>{
        if(p.side!==mySide) return;
        const d=Math.hypot(p.x-b.x,p.y-b.y);
        if(d<cd){cd=d;cp=p;}
      });
      if(cp&&cd<150){
        const ang=Math.atan2(msg.ty-b.y,msg.tx-b.x);
        const pwr=Math.min(msg.pwr||13,19);
        b.vx=Math.cos(ang)*pwr; b.vy=Math.sin(ang)*pwr;
      }
    }
  });

  ws.on('close',()=>{
    if(!room) return;
    delete room.ws[myKey];
    if(Object.keys(room.ws).length===0){clearInterval(room.interval);delete rooms[room.code];}
    else broadcast(room,{type:'opLeft'});
  });
});

server.listen(PORT,()=>console.log(`⚽ Сервер: http://localhost:${PORT}`));
