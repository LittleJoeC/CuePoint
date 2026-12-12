'use strict';
// Renderer-only instruction state. All actual actions remain in renderer.js
// and the existing narrow, trusted main-process handlers.
class CuePointGuide {
  constructor(api,refresh){this.api=api;this.refresh=refresh;this.preference=null;this.initialized=false;this.suppressed=false;this.saving=false;this.error='';}
  get active(){return this.preference?.status==='active';}
  get step(){return this.preference?.step??1;}
  async init(){
    if(this.initialized)return;this.initialized=true;
    let value;try{value=await this.api.onboarding();}catch{this.error='Setup guide preference could not be read. You can open the guide manually.';this.refresh();return;}
    if(value.preference?.status==='active'){this.preference=value.preference;this.suppressed=true;}
    else if(value.fresh)await this.set('active',1);
    else this.preference=value.preference;
  }
  async set(status,step){
    if(this.saving)return false;
    if(status==='active')this.suppressed=true;
    this.preference={version:1,status,step};this.saving=true;this.error='';this.refresh();
    try{await this.api.saveOnboarding(this.preference);}
    catch{this.error='Setup guide preference could not be saved. Your other settings are unchanged; the guide may reopen next time.';}
    finally{this.saving=false;this.refresh();}
    return true;
  }
  async afterCheck(ok){
    if(!this.active)return;
    if(!ok&&this.step!==1)await this.set('active',1);
    else if(ok&&this.step===1)await this.set('active',2);
  }
  async reopen(ok){return this.set('active',ok?2:1);}
  async equipment(selected){if(this.active&&this.step===2&&selected===true)return this.set('active',3);}
  async libraryDone(){if(this.active&&this.step===3)return this.set('active',4);}
  async later(){if(this.active&&[2,3].includes(this.step))return this.set('active',this.step+1);}
  async finish(){if(this.active&&this.step===4)return this.set('completed',4);}
  async skip(){if(this.active)return this.set('dismissed',this.step);}
}
const GUIDE_STEPS={
  1:{target:'guide-recordings',action:'choose-recordings',icon:'▱',title:'Choose your recordings folder',detail:'Select where CuePoint saves new recordings and finds existing sessions. Compatibility checks run automatically. If needed, choose another folder or use Check compatibility.'},
  2:{target:'guide-equipment',action:'choose-device',icon:'◉',title:'Connect your DJ equipment',detail:'Turn on compatible DJ equipment and choose your controller. If you only want Offline Replay or your equipment is unavailable, select Set up later.'},
  3:{target:'guide-libraries',action:'open-library-setup',icon:'▤',title:'Set up your music libraries',detail:'Open Library setup to discover remote libraries or choose local database folders. Library configuration is optional. Press Done to return here.'},
  4:{target:'guide-modes',action:null,icon:'≋',title:'You’re ready to explore CuePoint',detail:'Recording Studio connects to your DJ equipment and records sessions. Offline Replay opens existing recordings without a controller. Finish setup to choose a mode; recording never starts automatically.'}
};
// The callout is anchored in document flow immediately above its target.
// Unlike a fixed-coordinate overlay, this never covers the highlighted control
// or compatibility results and remains usable at small window sizes/large text.
class CuePointGuideView {
  constructor(guide,doc,win){
    this.guide=guide;this.doc=doc;this.win=win;this.target=null;this.action=null;this.inert=[];this.shown=0;
    this.card=doc.getElementById('guide-card');this.shade=doc.getElementById('guide-shade');
    this.later=doc.getElementById('guide-later');this.finish=doc.getElementById('guide-finish');this.skip=doc.getElementById('guide-skip');
    win.addEventListener('resize',()=>this.align());
    doc.addEventListener('keydown',event=>{if(this.shown&&event.key==='Escape'){event.preventDefault();this.skip.click();}});
  }
  get(id){return this.doc.getElementById(id);}
  clear(){
    if(this.target)this.target.classList.remove('guide-highlight');
    if(this.action)this.action.classList.remove('guide-action');
    for(const el of this.inert)el.inert=false;
    this.inert=[];this.target=null;this.action=null;this.shown=0;this.card.hidden=true;this.shade.hidden=true;
  }
  align(){
    if(!this.shown||!this.target)return;
    const card=this.card.getBoundingClientRect(),target=(this.action||this.target).getBoundingClientRect();
    const x=Math.max(20,Math.min(card.width-20,target.left+target.width/2-card.left));
    this.card.style.setProperty('--guide-arrow',x+'px');
  }
  update({busy,idle,libraryOpen,checked}){
    const guide=this.guide,notice=this.get('guide-notice');notice.textContent=guide.error;notice.hidden=!guide.error;
    if(!guide.active||busy||!idle||libraryOpen){if(this.shown)this.clear();return;}
    const step=guide.step,config=GUIDE_STEPS[step];
    if(this.shown!==step){
      this.clear();this.target=this.get(config.target);this.action=config.action?this.get(config.action):null;
      this.target.before(this.card);this.target.classList.add('guide-highlight');if(this.action)this.action.classList.add('guide-action');
      // Only sibling regions are inert; the active real controls retain their
      // existing disabled states. The final step is explanatory, not a launch.
      const regions=[this.get('guide-header'),...this.get('launcher-page').children];
      for(const el of regions)if(el!==this.target&&el!==this.card&&!el.inert){el.inert=true;this.inert.push(el);}
      if(step===4&&!this.target.inert){this.target.inert=true;this.inert.push(this.target);}
      this.get('guide-step').textContent=`Step ${step} of 4`;
      this.get('guide-icon').textContent=config.icon;this.get('guide-title').textContent=config.title;this.get('guide-detail').textContent=config.detail;
      this.later.hidden=step!==2&&step!==3;this.finish.hidden=step!==4;
      this.card.hidden=false;this.shade.hidden=false;this.shown=step;
      this.card.scrollIntoView({block:'start',behavior:'instant'});this.align();
      this.get('guide-title').focus({preventScroll:true});
    }
    this.later.disabled=guide.saving;this.finish.disabled=guide.saving||!checked;this.skip.disabled=guide.saving;
    this.get('guide-error').textContent=guide.error;this.get('guide-error').hidden=!guide.error;
    this.align();
  }
}
if(typeof module==='object'&&module.exports)module.exports={CuePointGuide,GUIDE_STEPS};
