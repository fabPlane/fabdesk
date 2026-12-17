// Fixed manufacturer downloads. Offset and length identify a single raw DEFLATE
// stream in the byte-pinned ZIP. Never extract archive paths or other members.
export const vendorArchives = [
  {
    name: "Seeed Studio XIAO SAMD21",
    url: "https://files.seeedstudio.com/wiki/Seeeduino-XIAO/res/seeeduino-xiao-samd21-3d-model.zip",
    digest: "a8d1c78b3dc0b7ec34806fdef52b51425da1913dd6d95ca7959529bb02fed170",
    archive: "1807c0868d558f2c1cb9de3471e1022c04cddc890a5ba9a042740a8cedda7536",
    offset: 79,
    length: 9062247,
    provider: "Seeed Studio",
  },
  {
    name: "Seeed Studio XIAO RP2040",
    url: "https://files.seeedstudio.com/wiki/XIAO-RP2040/res/seeed-studio-xiao-rp2040-3d-model.zip",
    digest: "e4e8be7d793a141ecb5a0c4efb710af97a47fc62cde28882b470a610396b48b9",
    archive: "9ccbbd26b597f9d3e1917ee71b52018e0717554523beb4af07f8bd1362e3726f",
    offset: 152147,
    length: 2004361,
    provider: "Seeed Studio",
  },
  {
    name: "Seeed Studio XIAO nRF52840 Sense",
    url: "https://files.seeedstudio.com/wiki/XIAO-BLE/seeed-studio-xiao-nrf52840-3d-model.zip",
    digest: "7aae140f838ec4ccf624e1902c56fb5ad1161d8dc3b0d759ba379d1a83d75890",
    archive: "0ee799787103e54f382a784abd425e841401934356d4e083308cb0f083bf63a8",
    offset: 2487912,
    length: 2629497,
    provider: "Seeed Studio",
  },
  {
    name: "Seeed Studio XIAO ESP32S3",
    url: "https://files.seeedstudio.com/wiki/SeeedStudio-XIAO-ESP32S3/res/seeed-studio-xiao-esp32s3-3d_model.zip",
    digest: "870ad45c7af5d92324cec4c6ae65fbf86e3b049d5a97ab9ffd9039ebd73455dd",
    archive: "0d552ed2cc7359ea132601f4f7fe2c9d816e2dfe4f58f6463e83f84a901d3650",
    offset: 2800761,
    length: 1336102,
    provider: "Seeed Studio",
  },
  {
    name: "Seeed Studio XIAO ESP32S3 Sense",
    url: "https://files.seeedstudio.com/wiki/SeeedStudio-XIAO-ESP32S3/res/seeed-studio-xiao-esp32s3-sense-3d_model.zip",
    digest: "a37c6b41d5660cd3310fea05edde0238762fe00da4de623936b7ca66814cb698",
    archive: "773c16cb7518a3a18df926979f24c7e224f19309aad69962ec8a54454e288c59",
    offset: 87,
    length: 5750700,
    provider: "Seeed Studio",
  },
  {
    name: "Raspberry Pi Pico",
    url: "https://pip-assets.raspberrypi.com/categories/610-raspberry-pi-pico/documents/RP-008311-DS-1-Pico-R3-step.zip",
    digest: "ea5c693afee3de73e9fcaab1892a5ed44bf789438b9b1e5906e9c4f9859cab8b",
    archive: "4008e557bd80d75119872d10460d9f30f2e0faf210606d058bbe78cd6598c931",
    offset: 74,
    length: 265024,
    provider: "Raspberry Pi",
  },
  {
    name: "Raspberry Pi Pico W",
    url: "https://pip-assets.raspberrypi.com/categories/686-raspberry-pi-pico-w/documents/RP-008318-DS-1-PicoW-step.zip",
    digest: "fa3af83ac3163504264fac1d60aaf2d5bb25ea3df44e302771e905576a718f21",
    archive: "fc282d072183f645718b3c1b0f456117b23b681c6b17073a8aa7131b53dba367",
    offset: 39,
    length: 838351,
    provider: "Raspberry Pi",
  },
  {
    name: "Raspberry Pi Pico 2",
    url: "https://pip-assets.raspberrypi.com/categories/1005-raspberry-pi-pico-2/documents/RP-009061-CA-2-Pico%202%20-%203D%20STEP.zip",
    digest: "d49ada10d893cfcb07cb4abced0a0a0cadca4c4150f153d874268ca06171a24f",
    archive: "74974c52ee695a1d2c638d8288c798b42236c60d7de7af5345b9a5017f993f82",
    offset: 1148,
    length: 2214264,
    provider: "Raspberry Pi",
  },
];
export function vendorArchive(name: string) {
  const normalize = (s: string) =>
    s
      .trim()
      .toUpperCase()
      .replace(/^SEEED STUDIO /, "")
      .replace(/[ _-]/g, "");
  return vendorArchives.find((item) => normalize(item.name) === normalize(name));
}
