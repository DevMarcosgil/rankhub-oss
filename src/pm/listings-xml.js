import {costKeys} from './listings-costs.js';

// Fixed vocabulary only. Keep XML text well-formed even if a legacy listing contains control characters.
const escapeText=value=>String(value).replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,'\uFFFD')
  .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\r','&#13;');
const field=(key,value)=>value==null?'':'<'+key+'>'+escapeText(value)+'</'+key+'>';
const listingKeys=['id','headline','description','rent_cents','currency','period','bedrooms','expires_at','city','state',...costKeys,'inquiry_url'];
export function catalogXml({expires_at,listings,withdrawn}){
  return '<?xml version="1.0" encoding="UTF-8"?>\n<catalog version="1" mode="replace">'+field('expires_at',expires_at)+
    '<listings>'+listings.map(row=>'<listing>'+listingKeys.map(key=>field(key,row[key])).join('')+'</listing>').join('')+
    '</listings><withdrawn>'+withdrawn.map(id=>field('id',id)).join('')+'</withdrawn></catalog>';
}
