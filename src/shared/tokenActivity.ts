export interface TokenCounts {input:number;output:number;cacheRead:number;cacheWrite:number;requests:number}
export interface TokenActivity {days:Record<string,number>;session:TokenCounts|null;partial:boolean;through:string}
export interface ActivityTarget {host:string;sid?:string}
