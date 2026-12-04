export function createSlosh(){
 let vx=0,vy=0,tilt=0,tiltRate=0,crest=0,crestRate=0,accum=0;
 const step=1/120;
 return {
  advance(dt,dx,dy){
   if(dt<=0)return;
   const targetX=dx/dt,targetY=dy/dt;
   accum+=dt;
   while(accum>=step){
    const k=1-Math.exp(-step/.032),dvx=(targetX-vx)*k,dvy=(targetY-vy)*k;
    vx+=dvx;vy+=dvy;
    tiltRate+=1.2*dvx-step*(106*tilt+5.6*tiltRate);
    crestRate+=.47*dvx+.67*dvy-step*(245*crest+7.4*crestRate);
    tilt+=tiltRate*step;crest+=crestRate*step;accum-=step;
   }
   this.angle=.67*Math.tanh(tilt/.67);
   this.ripple=10*Math.tanh(crest);
   this.moving=Math.abs(tilt)+Math.abs(tiltRate)+Math.abs(crest)+Math.abs(crestRate)+Math.abs(vx)+Math.abs(vy)>.002;
  },angle:0,ripple:0,moving:false
 };
}
const meterColors={
 green:[['#139643','#34C759','#9DECA8'],['#18A84E','#30D158','#A7F3B0']],
 orange:[['#DC710A','#FF9500','#FFD38A'],['#E78511','#FF9F0A','#FFDBA1']],
 red:[['#D12D36','#FF3B30','#FFB6A8'],['#E1323B','#FF453A','#FFC1B3']],
 pending:[['#787B80','#92959A','#C5C7CB'],['#93969B','#ADAEB3','#D0D1D4']]
};
export function meterBand(value){return value==null?'pending':value>90?'red':value>70?'orange':'green'}
function meterPalette(dark,meterValue){return meterColors[meterBand(meterValue)][dark?1:0]}


const shellLayers=new Map();
function opticalGlass(dark,pixels){
 const key=dark+'-'+pixels;
 if(shellLayers.has(key))return shellLayers.get(key);
 const back=document.createElement('canvas'),front=document.createElement('canvas');
 back.width=back.height=front.width=front.height=pixels;
 const bg=back.getContext('2d'),fg=front.getContext('2d');
 const body=bg.createImageData(pixels,pixels),coat=fg.createImageData(pixels,pixels);
 const soft=(value,edge)=>.5+.5*Math.tanh(value/edge);
 const windowLight=(x,y,cx,cy,w,h,e)=>soft(w-Math.abs(x-cx),e)*soft(h-Math.abs(y-cy),e);
 for(let j=0;j<pixels;j++)for(let i=0;i<pixels;i++){
  const x=((i+.5)/pixels-.5)*128/60.5,y=((j+.5)/pixels-.5)*128/60.5,rr=x*x+y*y;
  if(rr>=1)continue;
  const z=Math.sqrt(1-rr),rho=Math.sqrt(rr),rx=2*z*x,ry=2*z*y,rz=2*z*z-1;
  const angle=Math.atan2(rx,rz),elev=Math.asin(ry);
  const keylight=windowLight(angle+.38*elev,elev,-1.09,-.68,.36,.12,.048);
  const strip=windowLight(angle+.15*elev,elev,1.42,-.03,.10,.52,.052);
  const sill=windowLight(angle,elev,-.14,1.08,.59,.055,.04);
  const rim=Math.exp(-Math.pow((rho-.965)/.021,2)),edge=Math.exp(-Math.pow((rho-.993)/.011,2));
  const shade=Math.exp(-Math.pow((x-.71)/.27,2)-Math.pow((y-.10)/.85,2));
  const glow=Math.exp(-Math.pow((x+.31)/.62,2)-Math.pow((y+.36)/.72,2));
  const luminance=(dark?41:224)+(dark?13:17)*glow-(dark?13:21)*shade+(dark?49:12)*rim-(dark?3:30)*edge;
  const pos=4*(j*pixels+i), coverage=Math.min(1,(1-rho)*pixels/2);
  body.data[pos]=luminance-(dark?3:1);body.data[pos+1]=luminance+3;body.data[pos+2]=luminance+2;body.data[pos+3]=255*coverage;
  const fresnel=.04+.96*Math.pow(1-z,5);
  const graze=fresnel*(.15+.4*soft(-x-y,.4))+.30*rim*(.3+.7*soft(-x+y,.6));
  const alpha=Math.min(.96,keylight*.78+strip*.59+sill*.50+graze);
  coat.data[pos]=247;coat.data[pos+1]=253;coat.data[pos+2]=249;coat.data[pos+3]=255*coverage*alpha;
 }
 bg.putImageData(body,0,0);fg.putImageData(coat,0,0);
 const layers={back,front};shellLayers.set(key,layers);return layers;
}


export function paintMeter(canvas,dark,time,water,meterValue,material='glass',label=meterValue===null?null:Math.round(meterValue)){
 const size=Number(canvas.dataset.px), pixels=Math.round(size*Math.min(3,Math.max(2,devicePixelRatio)));
 if(canvas.width!==pixels||canvas.height!==pixels){canvas.width=pixels;canvas.height=pixels}
 const c=canvas.getContext('2d');c.setTransform(pixels/128,0,0,pixels/128,0,0);c.clearRect(0,0,128,128);
 const stops=(g,colors)=>{for(const [at,color] of colors)g.addColorStop(at,color);return g};
 const radial=(x,y,r,x2,y2,r2,colors)=>stops(c.createRadialGradient(x,y,r,x2,y2,r2),colors);
 const linear=(x,y,x2,y2,colors)=>stops(c.createLinearGradient(x,y,x2,y2),colors);
 const circle=(r,fill)=>{c.beginPath();c.arc(64,64,r,0,2*Math.PI);c.fillStyle=fill;c.fill()};
 const arc=(r,a,b,color,width)=>{c.beginPath();c.arc(64,64,r,a,b);c.strokeStyle=color;c.lineWidth=width;c.stroke()};
 const [shade,accent,light]=meterPalette(dark,meterValue);
 const tau=2*Math.PI, start=-Math.PI/2;
 if(material!=='glass'){
  const colors=material==='contrast'?getComputedStyle(canvas):null;
  const ink=colors?.color??(dark?'#eef3ec':'#26312b');
  const face=colors?.outlineColor??(dark?'#242a28':'#f6f7f3');
  const fill=colors?.borderTopColor??accent;
  circle(61,ink);circle(58.5,face);
  if(canvas.dataset.kind==='B'){
   arc(44,0,tau,ink,2);
   if(meterValue>0)arc(44,start,start+tau*meterValue/100,fill,6);
  }else if(meterValue>0){
   c.save();c.beginPath();c.arc(64,64,57,0,tau);c.clip();
   c.fillStyle=fill;c.fillRect(7,121-114*meterValue/100,114,114*meterValue/100);c.restore();
  }
  if(canvas.dataset.kind==='B'||label===null||material==='contrast'){
   const value=label===null?'—':label+'%';
   c.font='600 25px "Segoe UI",sans-serif';c.textAlign='center';
   if(canvas.dataset.kind!=='B' && label!==null){
    const width=c.measureText(value).width+12;c.fillStyle=face;c.fillRect(64-width/2,47,width,31);
   }
   c.fillStyle=ink;c.fillText(value,64,73);
  }
  return;
 }
 if(canvas.dataset.kind==='B'){
  // 表圈的亮边随角度变化，表盘和额度刻度各自独立。
  const bevel=stops(c.createConicGradient(-.8,64,64),[[0,'#cdd0cc'],[.11,'#8a918d'],[.28,'#edf0ec'],[.47,'#909894'],[.6,'#d9ded9'],[.79,'#84908b'],[.93,'#f7faf7'],[1,'#cdd0cc']]);
  circle(60.8,bevel);circle(59.3,dark?'#242a28':'#f6f7f3');
  circle(58.2,linear(25,15,94,116,[[0,dark?'#303633':'#fbfcf9'],[1,dark?'#212623':'#edf0eb']]));
  const tick=(r1,r2,a,color,width)=>{c.beginPath();c.moveTo(64+r1*Math.cos(a),64+r1*Math.sin(a));c.lineTo(64+r2*Math.cos(a),64+r2*Math.sin(a));c.strokeStyle=color;c.lineWidth=width;c.stroke()};
  for(let i=0;i<60;i++){const major=i%5===0;tick(major?49:51,54,start+tau*i/60,major?(dark?'#a3aea7':'#5e6962'):(dark?'#58645b':'#adb6ae'),major?1.25:.72)}
  c.lineCap='round';arc(44,0,tau,dark?'#46514a':'#cfd8d0',4.5);
  if(meterValue!==null&&meterValue>0){
   arc(44,start,start+tau*meterValue/100,accent,4.6);
   if(meterValue<100){const a=start+tau*meterValue/100;c.beginPath();c.arc(64+44*Math.cos(a),64+44*Math.sin(a),1.2,0,tau);c.fillStyle=light;c.fill()}
  }
  c.lineCap='butt';c.textAlign='center';c.fillStyle=dark?'#eef3ec':'#26312b';
  c.font='500 30px "Segoe UI",sans-serif';const value=label===null?'—':String(label), w=c.measureText(value).width;
  c.textAlign='left';c.fillText(value,64-(w+(meterValue===null?0:13))/2,72);
  if(meterValue!==null){c.font='500 12px "Segoe UI",sans-serif';c.fillText('%',64+(w-13)/2+2,71)}
  if(size>=96){c.textAlign='center';c.font='10px "Microsoft YaHei UI",sans-serif';c.fillStyle=dark?'#a5b1a9':'#647168';c.fillText(meterValue===null?'待回传':'已用',64,88)}
  return;
 }
 // 液体沿球壁收口。液面前后两条弧线共用交点，波高在两端自然衰减。
 const layers=opticalGlass(dark,pixels);c.drawImage(layers.back,0,0,128,128);
 c.save();c.beginPath();c.arc(64,64,57.4,0,tau);c.clip();
 const r=57.4,level=meterValue===null?0:meterValue/100,y=64+r*(1-2*level),half=Math.sqrt(Math.max(0,r*r-(y-64)**2)),depth=Math.min(4.4,half*.12);
 function surface(side,reverse){
  const n=48;
  for(let i=0;i<=n;i++){
   const u=(reverse?1-i/n:i/n)*2-1, z=Math.sqrt(Math.max(0,1-u*u)),wave=water?water.ripple*(1-4*u*u)*z*half/r:1.6*Math.sin(u*3+time)*z+.6*Math.sin(5*u-time*.7)*z;
   const x=64+half*u, yy=y+wave+side*depth*z;
   if(!reverse&&i===0)c.moveTo(x,yy);else c.lineTo(x,yy);
  }
 }
 if(level>0){
  c.save();c.translate(64,64);c.rotate(water?.angle||0);c.translate(-64,-64);
  c.save();c.beginPath();if(level===1){c.rect(0,0,128,128)}else{
   surface(-1,false);const a=Math.atan2(y-64,half);c.arc(64,64,r,a,Math.PI-a);c.closePath()
  }c.clip();
  c.fillStyle=linear(25,Math.max(5,y-5),70,126,[[0,light],[.24,accent],[.78,shade],[1,accent]]);c.fillRect(0,0,128,128);
  circle(61,radial(62,58,0,63,63,60,[[0,'#ffffff24'],[.65,'#00000000'],[.87,'#17202122'],[.96,'#ffffff88'],[1,'#171c1a30']]));
  c.restore();
  if(level<1){c.beginPath();surface(-1,false);surface(.65,true);c.closePath();c.fillStyle=linear(14,y-8,116,y+6,[[0,light],[.28,accent],[.65,light],[1,accent]]);c.fill();c.beginPath();surface(.65,false);c.strokeStyle='#ffffffba';c.lineWidth=.85;c.stroke()}
  c.restore();
 }
 c.restore();c.drawImage(layers.front,0,0,128,128);
 if(meterValue===null){c.textAlign='center';c.font='500 24px "Segoe UI"';c.fillStyle=dark?'#e0eae3':'#475a50';c.fillText('—',64,72)}
}
