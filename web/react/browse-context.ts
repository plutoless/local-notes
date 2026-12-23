export interface BrowseContext {
  order:string; archives:string; offset:number; directory:string; topic:string; search:string;
  selectedPath?:string|null; browseScroll:number; browseListScroll:number;
}
export class CollectionContexts {
  private contexts=new Map<string,BrowseContext>();
  private active:string|null=null;
  switch(next:string,current:BrowseContext):BrowseContext|null {
    if (this.active && current.order !== 'recent') this.contexts.set(this.active, {...current});
    this.active = ['notes', 'favorites'].includes(next) ? next : null;
    if (!this.active && next !== 'recent') return null;
    // Recent Notes is a fresh, unfiltered view over the whole Library.
    return {...(this.contexts.get(next)||{order:next==='recent'?'recent':'current',archives:'include',offset:0,directory:'*',topic:'',search:'',selectedPath:null,browseScroll:0,browseListScroll:0})};
  }
}
