//! Read-only Windows routing and endpoint queries. No firewall or OS policy changes.
use std::{mem::MaybeUninit, net::Ipv4Addr};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetBestRoute, GetExtendedUdpTable, MIB_IPFORWARDROW, MIB_UDPROW_OWNER_PID, UDP_TABLE_OWNER_PID,
};

pub fn gateway() -> Option<Ipv4Addr> {
    let mut row = MaybeUninit::<MIB_IPFORWARDROW>::uninit();
    // SAFETY: GetBestRoute initializes the complete output on success.
    if unsafe { GetBestRoute(0, 0, row.as_mut_ptr()) } != 0 {
        return None;
    }
    let row = unsafe { row.assume_init() };
    (row.dwForwardMask == 0).then(|| Ipv4Addr::from(row.dwForwardNextHop.to_ne_bytes()))
}

pub fn owner(port: u16, local: Ipv4Addr) -> Option<u32> {
    // One count followed by DWORD-aligned MIB_UDPROW_OWNER_PID rows.
    let mut buf = vec![0u32; 65536];
    let mut bytes = (buf.len() * 4) as u32;
    // SAFETY: buffer is aligned, writable, and has the advertised byte length.
    if unsafe {
        GetExtendedUdpTable(
            buf.as_mut_ptr().cast(),
            &mut bytes,
            0,
            2,
            UDP_TABLE_OWNER_PID,
            0,
        )
    } != 0
    {
        return None;
    }
    let count = buf[0] as usize;
    if count > (buf.len() - 1) * 4 / size_of::<MIB_UDPROW_OWNER_PID>() {
        return None;
    }
    // SAFETY: the count is bounded above, rows have DWORD alignment, all fields are u32.
    let rows = unsafe {
        std::slice::from_raw_parts(buf[1..].as_ptr().cast::<MIB_UDPROW_OWNER_PID>(), count)
    };
    let mut matches = rows.iter().filter(|r| {
        u16::from_be(r.dwLocalPort as u16) == port
            && (r.dwLocalAddr == 0 || r.dwLocalAddr.to_ne_bytes() == local.octets())
    });
    let pid = matches.next()?.dwOwningPid;
    matches.next().is_none().then_some(pid)
}
