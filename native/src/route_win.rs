//! Route Check on Windows: which interface the IP stack would send a packet to
//! a given address through, and what each interface is.
//!
//! Read-only. `GetBestRoute2` asks the stack the same question it answers for
//! a real `connect()`: longest prefix first, then route + interface metric.
//! `GetAdaptersAddresses` describes the interfaces so the caller can tell a
//! tunnel (Wintun / WireGuard / TAP / a vendor VPN adapter) from a LAN card.

use crate::{NetInterfaceInfo, RouteLookup};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;
use windows::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
use windows::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, GetBestRoute2, GAA_FLAG_INCLUDE_ALL_INTERFACES, GAA_FLAG_SKIP_ANYCAST,
    GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH, MIB_IPFORWARD_ROW2,
};
use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows::Win32::Networking::WinSock::{
    AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR, SOCKADDR_IN, SOCKADDR_IN6, SOCKADDR_INET,
};

fn to_sockaddr(ip: IpAddr) -> SOCKADDR_INET {
    let mut sa = SOCKADDR_INET::default();
    match ip {
        IpAddr::V4(v4) => {
            let mut sin = SOCKADDR_IN::default();
            sin.sin_family = AF_INET;
            // S_addr is the address in network byte order, i.e. the octets
            // as they sit in memory.
            sin.sin_addr.S_un.S_addr = u32::from_ne_bytes(v4.octets());
            sa.Ipv4 = sin;
        }
        IpAddr::V6(v6) => {
            let mut sin6 = SOCKADDR_IN6::default();
            sin6.sin6_family = AF_INET6;
            sin6.sin6_addr.u.Byte = v6.octets();
            sa.Ipv6 = sin6;
        }
    }
    sa
}

fn from_sockaddr_inet(sa: &SOCKADDR_INET) -> Option<IpAddr> {
    unsafe {
        if sa.si_family == AF_INET {
            let raw = sa.Ipv4.sin_addr.S_un.S_addr;
            Some(IpAddr::V4(Ipv4Addr::from(raw.to_ne_bytes())))
        } else if sa.si_family == AF_INET6 {
            Some(IpAddr::V6(Ipv6Addr::from(sa.Ipv6.sin6_addr.u.Byte)))
        } else {
            None
        }
    }
}

/// `SOCKET_ADDRESS.lpSockaddr` as an IP, for the DNS server list.
unsafe fn from_sockaddr_ptr(p: *const SOCKADDR) -> Option<IpAddr> {
    if p.is_null() {
        return None;
    }
    let family = (*p).sa_family;
    if family == AF_INET {
        let sin = &*(p as *const SOCKADDR_IN);
        Some(IpAddr::V4(Ipv4Addr::from(sin.sin_addr.S_un.S_addr.to_ne_bytes())))
    } else if family == AF_INET6 {
        let sin6 = &*(p as *const SOCKADDR_IN6);
        Some(IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.u.Byte)))
    } else {
        None
    }
}

fn is_unspecified(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_unspecified(),
        IpAddr::V6(v6) => v6.is_unspecified(),
    }
}

pub fn lookup_routes(addresses: Vec<String>) -> Vec<RouteLookup> {
    addresses
        .into_iter()
        .map(|address| {
            let mut out = RouteLookup {
                address: address.clone(),
                interface_index: None,
                next_hop: None,
                prefix: None,
                error: None,
            };
            let ip = match IpAddr::from_str(address.trim()) {
                Ok(ip) => ip,
                Err(_) => {
                    out.error = Some("not an IP address".into());
                    return out;
                }
            };
            let dest = to_sockaddr(ip);
            let mut row = MIB_IPFORWARD_ROW2::default();
            let mut source = SOCKADDR_INET::default();
            let rc = unsafe { GetBestRoute2(None, 0, None, &dest, 0, &mut row, &mut source) };
            if rc != NO_ERROR {
                out.error = Some(format!("no route (error {})", rc.0));
                return out;
            }
            out.interface_index = Some(row.InterfaceIndex);
            if let Some(hop) = from_sockaddr_inet(&row.NextHop) {
                if !is_unspecified(&hop) {
                    out.next_hop = Some(hop.to_string());
                }
            }
            if let Some(p) = from_sockaddr_inet(&row.DestinationPrefix.Prefix) {
                out.prefix = Some(format!("{}/{}", p, row.DestinationPrefix.PrefixLength));
            }
            out
        })
        .collect()
}

unsafe fn pwstr_to_string(p: windows::core::PWSTR) -> String {
    if p.is_null() {
        String::new()
    } else {
        p.to_string().unwrap_or_default()
    }
}

pub fn list_net_interfaces() -> napi::Result<Vec<NetInterfaceInfo>> {
    let flags = GAA_FLAG_INCLUDE_ALL_INTERFACES | GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST;
    // The adapter list rarely needs more than this; grow on overflow, which
    // also covers an adapter appearing between the two calls.
    let mut size: u32 = 32 * 1024;
    let mut buf: Vec<u64> = Vec::new();
    for _ in 0..4 {
        buf = vec![0u64; (size as usize + 7) / 8];
        let rc = unsafe {
            GetAdaptersAddresses(
                AF_UNSPEC.0 as u32,
                flags,
                None,
                Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
                &mut size,
            )
        };
        if rc == NO_ERROR.0 {
            break;
        }
        if rc != ERROR_BUFFER_OVERFLOW.0 {
            return Err(napi::Error::from_reason(format!(
                "GetAdaptersAddresses failed: {}",
                rc
            )));
        }
        buf.clear();
    }
    if buf.is_empty() {
        return Err(napi::Error::from_reason(
            "GetAdaptersAddresses: buffer kept growing",
        ));
    }

    let mut out = Vec::new();
    let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
    while !cur.is_null() {
        let a = unsafe { &*cur };
        let index = unsafe { a.Anonymous1.Anonymous.IfIndex };
        let mut dns_servers = Vec::new();
        let mut d = a.FirstDnsServerAddress;
        while !d.is_null() {
            let entry = unsafe { &*d };
            if let Some(ip) = unsafe { from_sockaddr_ptr(entry.Address.lpSockaddr) } {
                dns_servers.push(ip.to_string());
            }
            d = entry.Next;
        }
        let mut addresses = Vec::new();
        let mut u = a.FirstUnicastAddress;
        while !u.is_null() {
            let entry = unsafe { &*u };
            if let Some(ip) = unsafe { from_sockaddr_ptr(entry.Address.lpSockaddr) } {
                addresses.push(ip.to_string());
            }
            u = entry.Next;
        }
        out.push(NetInterfaceInfo {
            index,
            ipv6_index: a.Ipv6IfIndex,
            name: unsafe { pwstr_to_string(a.FriendlyName) },
            description: unsafe { pwstr_to_string(a.Description) },
            if_type: a.IfType,
            tunnel_type: a.TunnelType.0 as u32,
            up: a.OperStatus == IfOperStatusUp,
            addresses,
            dns_servers,
            ipv4_metric: a.Ipv4Metric,
            ipv6_metric: a.Ipv6Metric,
        });
        cur = a.Next;
    }
    Ok(out)
}
