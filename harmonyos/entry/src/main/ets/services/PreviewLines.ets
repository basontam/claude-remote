// ArkUI requests only the visible source lines, including after a line-number jump.
export class PreviewLines implements IDataSource {
  lines:string[];
  constructor(text:string) { this.lines = text.split(/\r?\n/); }
  totalCount():number { return this.lines.length; }
  getData(index:number):string { return this.lines[index]; }
  registerDataChangeListener(_listener:DataChangeListener):void {}
  unregisterDataChangeListener(_listener:DataChangeListener):void {}
}
