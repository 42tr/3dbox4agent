// Keep the first normal refresh prompt. Stagger subsequent retries so
// multiple open runs do not all reconnect at the same time.
export function retryDelay(base:number,failures:number){
  if(!failures)return base;
  const delay=Math.min(15000,base*2**Math.min(failures,5));
  return Math.round(delay*(0.85+Math.random()*0.15));
}
