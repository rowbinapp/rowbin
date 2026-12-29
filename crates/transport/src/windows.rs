//! Local-only named pipes. The rendezvous file lives inside the private
//! profile and is replaced only by the process holding service.lock.
use anyhow::{Context, Result, ensure};
use std::{
    env,
    ffi::c_void,
    fs, io,
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    ptr::null_mut,
};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, LocalFree},
    Security::{
        ACCESS_ALLOWED_ACE,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetNamedSecurityInfoW, SE_FILE_OBJECT,
        },
        DACL_SECURITY_INFORMATION, GetAce, GetTokenInformation, OWNER_SECURITY_INFORMATION,
        SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    Storage::FileSystem::{CreateDirectoryW, FILE_ATTRIBUTE_REPARSE_POINT},
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

struct Allocation(*mut c_void);
impl Drop for Allocation {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}
fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
// SAFETY: only called with SIDs owned by the token or a live descriptor.
unsafe fn sid_string(sid: *mut c_void) -> io::Result<String> {
    let mut out = null_mut();
    unsafe {
        check(ConvertSidToStringSidW(sid, &mut out))?;
        let _guard = Allocation(out.cast());
        let mut len = 0;
        while *out.add(len) != 0 {
            len += 1
        }
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(
            out, len,
        )))
    }
}
fn user() -> io::Result<String> {
    // TOKEN_USER and the variable-length SID fit in this aligned buffer.
    let mut buffer = [0usize; 128];
    let mut size = 0;
    let mut token = null_mut();
    unsafe {
        check(OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY,
            &mut token,
        ))?;
        let result = check(GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            size_of_val(&buffer) as u32,
            &mut size,
        ));
        CloseHandle(token);
        result?;
        sid_string((*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid)
    }
}
fn private<T>(
    sddl: String,
    f: impl FnOnce(&mut SECURITY_ATTRIBUTES) -> io::Result<T>,
) -> io::Result<T> {
    let encoded: Vec<u16> = sddl.encode_utf16().chain([0]).collect();
    let mut descriptor = null_mut();
    // Keep the descriptor alive for the entire synchronous OS call.
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            encoded.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        ))?;
    }
    let _guard = Allocation(descriptor);
    f(&mut SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    })
}

pub fn home() -> Result<PathBuf> {
    let dir = match env::var_os("ROWBIN_HOME") {
        Some(dir) => std::path::absolute(dir)?,
        None => {
            PathBuf::from(env::var_os("LOCALAPPDATA").context("Set LOCALAPPDATA or ROWBIN_HOME")?)
                .join("Rowbin")
        }
    };
    let path: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let sid = user()?;
    if !dir.try_exists()? {
        fs::create_dir_all(dir.parent().context("Invalid profile directory")?)?;
        let result = private(format!("O:{sid}D:P(A;OICI;FA;;;{sid})"), |sa| unsafe {
            check(CreateDirectoryW(path.as_ptr(), sa))
        });
        if let Err(e) = result
            && e.raw_os_error() != Some(ERROR_ALREADY_EXISTS as i32)
        {
            return Err(e.into());
        }
    }
    let meta = dir.symlink_metadata()?;
    ensure!(
        meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "Select a private local directory"
    );
    let (mut owner, mut acl, mut sd) = (null_mut(), null_mut(), null_mut());
    // GetNamedSecurityInfo returns pointers into sd. Never modify permissions
    // on an existing folder selected by the user.
    unsafe {
        let err = GetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut sd,
        );
        if err != 0 {
            return Err(io::Error::from_raw_os_error(err as i32).into());
        }
        let _guard = Allocation(sd);
        ensure!(
            !owner.is_null() && sid_string(owner)? == sid && !acl.is_null(),
            "The Rowbin profile must belong to this user"
        );
        for i in 0..(*acl).AceCount {
            let mut ace = null_mut();
            check(GetAce(acl, i.into(), &mut ace))?;
            let ace = ace.cast::<ACCESS_ALLOWED_ACE>();
            ensure!((*ace).Header.AceType == 0, "Unsupported profile permission");
            let granted = sid_string(std::ptr::addr_of_mut!((*ace).SidStart).cast())?;
            ensure!(
                granted == sid || matches!(granted.as_str(), "S-1-5-18" | "S-1-5-32-544"),
                "Select a private directory accessible only by this account, SYSTEM and administrators"
            );
        }
    }
    Ok(dir)
}

fn name(id: uuid::Uuid) -> String {
    format!(r"\\.\pipe\rowbin-v{}-{id}", super::VERSION)
}
pub async fn connect(path: &Path) -> io::Result<NamedPipeClient> {
    let id = uuid::Uuid::parse_str(&fs::read_to_string(path)?)
        .map_err(|_| io::ErrorKind::InvalidData)?;
    ClientOptions::new().open(name(id))
}
fn create(address: &str, first: bool) -> io::Result<NamedPipeServer> {
    private(format!("D:P(A;;GA;;;{})", user()?), |attributes| {
        // The kernel copies the descriptor before returning.
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(address, std::ptr::from_mut(attributes).cast())
        }
    })
}
pub struct Listener {
    address: String,
    server: NamedPipeServer,
}
impl Listener {
    pub fn bind(path: &Path) -> io::Result<Self> {
        let id = uuid::Uuid::new_v4();
        let address = name(id);
        let server = create(&address, true)?;
        fs::write(path, id.to_string())?;
        Ok(Self { address, server })
    }
    pub async fn accept(&mut self) -> io::Result<(NamedPipeServer, ())> {
        self.server.connect().await?;
        let next = create(&self.address, false)?;
        Ok((std::mem::replace(&mut self.server, next), ()))
    }
}
