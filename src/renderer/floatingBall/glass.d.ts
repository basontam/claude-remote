export function createSlosh():{angle:number; ripple:number; moving:boolean; advance:(dt:number,dx:number,dy:number)=>void}
export function meterBand(value:number|null):'pending'|'green'|'orange'|'red'
export function paintMeter(canvas:HTMLCanvasElement,dark:boolean,time:number,water:{angle:number;ripple:number},used:number|null,material?:'glass'|'solid'|'contrast',label?:number|null):void
