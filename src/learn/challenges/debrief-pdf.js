// The same in-process PDF engine as estimates and certificates. No files,
// provider calls, customer identifiers or hidden simulation inputs.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';

const ink=rgb(.055,.16,.24), teal=rgb(.025,.4,.36), muted=rgb(.27,.36,.43);
const mint=rgb(.89,.97,.94),line=rgb(.73,.82,.84),paper=rgb(.96,.98,.99);
const safe=value=>String(value).replaceAll('→',' to ').replaceAll('−','-')
  .replace(/[^\x20-\x7e\xa0-\xff‘’“”–—…]/g,' ').replace(/\s+/g,' ').trim();
function wrapped(font,text,size,width){
  const lines=[];
  let current='';
  for(const word of safe(text).split(' ')){
    const next=current?current+' '+word:word;
    if(current && font.widthOfTextAtSize(next,size)>width){lines.push(current);current=word;}
    else current=next;
  }
  return [...lines,current];
}

export async function renderDebrief(game){
  const doc=await PDFDocument.create();
  const normal=await doc.embedFont(StandardFonts.Helvetica);
  const bold=await doc.embedFont(StandardFonts.HelveticaBold);
  const form=doc.getForm();
  const {board:{result,metrics},comparison,debrief,journal}=game;
  doc.setTitle('Practice debrief | '+game.title);
  doc.setAuthor('RankHub');
  let page,y;
  const box=(x,top,width,height,color)=>page.drawRectangle({x,y:792-top-height,width,height,color});
  const text=(value,x,top,size=11,font=normal,color=ink)=>
    page.drawText(safe(value),{x,y:792-top-size,font,size,color});
  const start=title=>{
    page=doc.addPage([612,792]);
    box(40,33,532,3,teal);
    text('RANKHUB    /    PLAY & LEARN',40,48,10,bold,teal);
    text('PRACTICE   /   '+game.history[0].day+'   /   RUN '+game.sessions,383,48,10,bold,muted);
    text(title,40,70,24,bold);
    box(40,746,532,1,line);
    text('Fictional exercise    /    Keep personal and client details out of your notes.',40,757,9,normal,muted);
    text('PAGE '+doc.getPageCount(),526,757,9,bold,teal);
    y=114;
  };
  function block(value,size=11,font=normal,color=ink,offset=0){
    for(const row of wrapped(font,value,size,532-offset)){
      text(row,40+offset,y,size,font,color);
      y+=size+4;
    }
  }
  start(game.title);
  box(40,y,532,56,mint);
  text(result.score+' / 100',54,y+13,21,bold,teal);
  text(result.won?'Goal reached':'Case review',202,y+9,13,bold);
  const delta=comparison?result.score-comparison.score:0;
  const change=delta===0?'Same score as last time':(delta>0?'+':'')+delta+' point'+(Math.abs(delta)===1?'':'s')+' since the last attempt';
  text(comparison?change:game.role,202,y+29,11,normal,muted);
  y+=74;
  block(game.success,12,bold);
  y+=6;
  block(result.summary);
  y+=16;
  for(let n=0;n<metrics.length;n+=2){
    const cells=metrics.slice(n,n+2).map(m=>wrapped(bold,m.label+'   /   '+m.value,11,241));
    const height=14+15*Math.max(...cells.map(c=>c.length));
    for(const [i,rows] of cells.entries()){
      box(40+i*269,y,263,height,paper);
      rows.forEach((row,k)=>text(row,50+i*269,y+6+15*k,11,bold));
    }
    y+=height+5;
  }
  y+=16;
  block('In your business',16,bold,teal);
  y+=4;
  block(result.lesson);
  y+=16;
  for(const {id,text:prompt} of debrief.prompts){
    if(y+105>738)start('Your next decision');
    block(prompt,11,bold);
    y+=6;
    const field=form.createTextField(id);
    field.enableMultiline();
    field.setMaxLength(180);
    field.addToPage(page,{x:40,y:792-y-58,width:532,height:58,font:normal,textColor:ink,backgroundColor:paper,borderColor:line,borderWidth:1});
    field.setFontSize(11);
    y+=74;
  }
  start('Decision log');
  block(game.title+'   /   '+game.category,12,bold,teal);
  y+=17;
  for(const [i,move] of journal.entries()){
    const prev=comparison?.choices[i];
    const changed=prev && prev.choice!==move.choice;
    const heading=move.title+'   /   '+move.label;
    const last=changed?'Last time you chose '+prev.label+'.':'';
    const height=29+16*wrapped(bold,heading,12,494).length+
      15*wrapped(normal,move.feedback,11,494).length+(changed?14*wrapped(normal,last,10,494).length:0);
    if(y+height>740)start('Decision log continued');
    box(40,y,28,25,mint);
    text(String(i+1).padStart(2,'0'),47,y+5,11,bold,teal);
    block(heading,12,bold,ink,38);
    y+=4;
    block(move.feedback,11,normal,muted,38);
    if(changed)block(last,10,normal,teal,38);
    y+=10;box(78,y,494,1,line);y+=13;
  }
  form.updateFieldAppearances(normal);
  return Buffer.from(await doc.save());
}
