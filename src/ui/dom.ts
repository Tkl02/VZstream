export const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const setText = (id: string, text: string) => { el(id).textContent = text; };
