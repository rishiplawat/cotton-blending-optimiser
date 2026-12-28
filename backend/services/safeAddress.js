// Which addresses this server may be asked to call.
//
// A mill can enter an address for us to fetch from or post to. Left unchecked,
// that lets anyone make our server talk to itself, to the cloud's metadata
// service or to a private network behind it. So private addresses are refused
// twice: when the address is entered, and again on the address the name
// resolves to at the moment of connecting, because a name can be changed to
// point somewhere else in between.

const dns = require("node:dns");
const net = require("node:net");

/** True for loopback, private, link-local, carrier NAT, multicast and reserved addresses. */
function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    // an IPv4 address written as IPv6 (::ffff:10.0.0.1, 64:ff9b::10.0.0.1) is judged as IPv4
    const m = x.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return isPrivateIp(m[1]);
    if (x.startsWith("::ffff:") || x.startsWith("64:ff9b:")) return true;
    return /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff");
  }
  return true;
}

/** dns.lookup that refuses names resolving to a private address (checked at connect time). */
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return cb(Object.assign(new Error("That address is inside a private network."), { code: "EPRIVATE" }));
    if (options?.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}

module.exports = { isPrivateIp, safeLookup };
