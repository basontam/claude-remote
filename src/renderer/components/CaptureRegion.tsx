import React,{useRef,useState} from 'react'
import {createPortal} from 'react-dom'

type Point={x:number;y:number}
export default function CaptureRegion({image,finish}:{image:string;finish:(rect:{x:number;y:number;width:number;height:number}|null)=>void}){
  const picture=useRef<HTMLImageElement>(null)
  const start=useRef<Point|null>(null)
  const [selection,setSelection]=useState<{x:number;y:number;width:number;height:number}|null>(null)
  function point(e:React.PointerEvent){
    const box=picture.current!.getBoundingClientRect()
    return {x:Math.min(1,Math.max(0,(e.clientX-box.left)/box.width)),y:Math.min(1,Math.max(0,(e.clientY-box.top)/box.height))}
  }
  function accept(){
    const img=picture.current
    if(!img)return
    const w=img.naturalWidth,h=img.naturalHeight
    if(!selection){finish({x:0,y:0,width:w,height:h});return}
    const x=Math.round(selection.x*w),y=Math.round(selection.y*h)
    const width=Math.round((selection.x+selection.width)*w)-x,height=Math.round((selection.y+selection.height)*h)-y
    if(width>0 && height>0)finish({x,y,width,height})
  }
  return createPortal(<div className="capture-shade" role="dialog" aria-modal="true" aria-label="选择截图区域" onKeyDown={e=>{if(e.key==='Escape')finish(null)}}>
    <section><header><b>截图</b><span>拖动选择区域，或使用整张截图</span></header>
    <div className="capture-preview" onPointerDown={e=>{start.current=point(e);setSelection(null);e.currentTarget.setPointerCapture(e.pointerId)}} onPointerMove={e=>{const a=start.current;if(!a)return;const b=point(e);setSelection({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y)})}} onPointerUp={()=>{start.current=null}}>
      <img ref={picture} src={image} alt="当前显示器截图" draggable={false}/>{selection && <i style={{left:selection.x*100+'%',top:selection.y*100+'%',width:selection.width*100+'%',height:selection.height*100+'%'}}/>}
    </div><footer><span className="dialog-action-group"><button autoFocus onClick={()=>finish(null)}>取消</button><button onClick={accept}>{selection?'使用选区':'使用整张截图'}</button></span></footer></section>
  </div>,document.body)
}
