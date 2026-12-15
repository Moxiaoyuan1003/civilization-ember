/**
 * pdfjs-dist 的 legacy worker 模块没有自带类型声明，
 * 这里补一个声明，让「动态 import worker 模块」这行代码能通过类型检查。
 */
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs'
