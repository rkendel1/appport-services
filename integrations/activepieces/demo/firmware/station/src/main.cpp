// Station 1 on an ESP32: a gate, a label reader, three beams, a light, a display and an override switch.
//
// NOT YET RUN ON HARDWARE. It is the counterpart of floor/simulator.mjs and keeps the same rules:
//   - It acts once for a command id, and never on a command past its expiresAt.
//   - The gate closes by itself. The time is kept here, so a lost connection cannot leave it open.
//   - It opens only for the package that is on the pad, and only while the override is off.
#include <Adafruit_SSD1306.h>
#include <ArduinoJson.h>
#include <ESP32Servo.h>
#include <MQTT.h>
#include <WiFi.h>
#include <esp_task_wdt.h>
#include <time.h>

#include <deque>

#include "config.h"

namespace pins {
constexpr int kServo = 13, kIntakeBeam = 34, kShipBeam = 35, kInspectBeam = 32, kOverride = 33;
constexpr int kReady = 25, kWorking = 26, kHold = 27, kFault = 14;
constexpr int kReaderRx = 16, kReaderTx = 17, kSda = 21, kScl = 22;
}  // namespace pins

namespace limits {
constexpr int kHomeDegrees = 90, kShipDegrees = 52, kInspectDegrees = 128;
constexpr long kMinOpenSeconds = 1, kMaxOpenSeconds = 10;
constexpr unsigned long kSettleMs = 60, kPadStillMs = 300, kReadLabelMs = 2500, kReportMs = 2000, kServoTravelMs = 300, kTransitMs = 15000;
constexpr int kWatchdogSeconds = 8, kRemembered = 24;
constexpr size_t kPending = 8;
}  // namespace limits

// A beam or a switch, read as steady once it has not changed for a while.
class Steady {
 public:
  Steady(int pin, unsigned long ms) : pin_(pin), ms_(ms) {}
  bool changed() {
    const bool now = digitalRead(pin_) == LOW;
    if (now != seen_) { seen_ = now; since_ = millis(); }
    if (seen_ == value_ || millis() - since_ < ms_) return false;
    value_ = seen_;
    return true;
  }
  bool on() const { return value_; }

 private:
  int pin_;
  unsigned long ms_, since_ = 0;
  bool seen_ = false, value_ = false;
};

struct Answer { String id, body; };

WiFiClient network;
MQTTClient mqtt(1024);
Servo servo;
Adafruit_SSD1306 screen(128, 64, &Wire, -1);
HardwareSerial reader(2);
Steady intake(pins::kIntakeBeam, limits::kPadStillMs), shipBeam(pins::kShipBeam, limits::kSettleMs), inspectBeam(pins::kInspectBeam, limits::kSettleMs), override_(pins::kOverride, limits::kSettleMs);

Answer remembered[limits::kRemembered];
int nextAnswer = 0;
String gate = "home", light = "ready", line1 = "STATION 1", line2 = "STARTING", onPad, inTransit, label;
std::deque<String> pending;  // Handed over by the MQTT callback: nothing may be published from inside it.
unsigned long closesAt = 0, readsUntil = 0, reportAt = 0, transitUntil = 0, retryAt = 0;
bool reading = false;
int skip = 0;

String topic(const char* what) { return String("floor/") + STATION_ID + "/" + what; }

String isoNow() {
  timeval tv;
  gettimeofday(&tv, nullptr);
  tm utc;
  gmtime_r(&tv.tv_sec, &utc);
  char text[32];
  const size_t n = strftime(text, sizeof text, "%Y-%m-%dT%H:%M:%S", &utc);
  snprintf(text + n, sizeof text - n, ".%03ldZ", tv.tv_usec / 1000L);
  return text;
}

bool clockIsSet() { return time(nullptr) > 1700000000; }

// ISO 8601 in UTC, as the provider writes it. Texts of one format in one zone compare as times do.
bool expired(const char* expiresAt) { return !clockIsSet() || expiresAt == nullptr || isoNow() >= String(expiresAt); }

void send(const char* what, JsonDocument& body, bool retained = false, int qos = 1) {
  String text;
  serializeJson(body, text);
  mqtt.publish(topic(what), text, retained, qos);
}

void report() {
  JsonDocument body;
  body["ts"] = isoNow();
  body["hardware"] = "esp32";
  body["intake"]["present"] = intake.on();
  body["intake"]["code"] = onPad;
  body["gate"] = gate;
  body["override"] = override_.on();
  body["light"] = light;
  body["display"]["line1"] = line1;
  body["display"]["line2"] = line2;
  send("state", body, true, 0);
  reportAt = millis() + limits::kReportMs;
}

void event(const char* what, void (*fill)(JsonDocument&)) {
  JsonDocument body;
  char id[48];
  snprintf(id, sizeof id, "%s-%08lx%08lx", STATION_ID, static_cast<unsigned long>(esp_random()), static_cast<unsigned long>(esp_random()));
  body["eventId"] = id;
  body["ts"] = isoNow();
  fill(body);
  send(what, body);
}

void moveGate(const String& to) {
  servo.write(to == "ship" ? limits::kShipDegrees : to == "inspect" ? limits::kInspectDegrees : limits::kHomeDegrees);
  gate = to;
}

void setLight(const String& to) {
  light = to;
  digitalWrite(pins::kReady, to == "ready");
  digitalWrite(pins::kWorking, to == "working");
  digitalWrite(pins::kHold, to == "hold");
  digitalWrite(pins::kFault, to == "fault");
}

void show(const String& first, const String& second) {
  line1 = first.substring(0, 16);
  line2 = second.substring(0, 16);
  screen.clearDisplay();
  screen.setTextColor(SSD1306_WHITE);
  screen.setTextSize(1);
  screen.setCursor(0, 12);
  screen.println(line1);
  screen.setCursor(0, 36);
  screen.println(line2);
  screen.display();
}

void refuse(JsonDocument& answer, const char* code, const String& message) {
  answer["status"] = "rejected";
  answer["error"]["code"] = code;
  answer["error"]["message"] = message;
}

void act(const String& capability, JsonObjectConst input, JsonDocument& answer) {
  if (capability == "look") {
    answer["status"] = "completed";
    answer["output"]["present"] = intake.on();
    answer["output"]["code"] = onPad;
    return;
  }
  if (capability == "signal") {
    setLight(input["state"].as<String>());
    answer["status"] = "completed";
    return;
  }
  if (capability == "show") {
    show(input["line1"].as<String>(), input["line2"].as<String>());
    answer["status"] = "completed";
    return;
  }
  if (capability != "route") return refuse(answer, "UNSUPPORTED", "No such operation");

  const String package = input["package"].as<String>(), lane = input["lane"].as<String>();
  if (override_.on()) return refuse(answer, "MANUAL_OVERRIDE", "The manual override is on");
  if (gate != "home") return refuse(answer, "GATE_BUSY", "The gate is not at home");
  if (lane != "ship" && lane != "inspect") return refuse(answer, "NO_LANE", "There is no such lane");
  if (!intake.on()) return refuse(answer, "NO_PACKAGE", "No package is on the pad");
  if (onPad != package) return refuse(answer, "WRONG_PACKAGE", (onPad.isEmpty() ? String("An unread package") : onPad) + " is on the pad, not " + package);
  const long openSeconds = constrain(input["openSeconds"] | 4L, limits::kMinOpenSeconds, limits::kMaxOpenSeconds);
  moveGate(lane);
  closesAt = millis() + openSeconds * 1000UL;
  inTransit = package;
  transitUntil = millis() + limits::kTransitMs;
  delay(limits::kServoTravelMs);
  answer["status"] = "completed";
  answer["output"]["lane"] = lane;
  answer["output"]["openSeconds"] = openSeconds;
}

void obey(const String& text) {
  JsonDocument command;
  if (deserializeJson(command, text) || !command["id"].is<const char*>()) return;
  const String id = command["id"].as<String>();
  for (const Answer& given : remembered) {
    if (given.id == id) { mqtt.publish(topic("replies"), given.body, false, 1); return; }
  }
  if (expired(command["expiresAt"])) return;
  JsonDocument answer;
  answer["id"] = id;
  act(command["capability"].as<String>(), command["input"].as<JsonObjectConst>(), answer);
  Answer& slot = remembered[nextAnswer];
  nextAnswer = (nextAnswer + 1) % limits::kRemembered;
  slot.id = id;
  slot.body = "";
  serializeJson(answer, slot.body);
  mqtt.publish(topic("replies"), slot.body, false, 1);
  report();
}

void received(String&, String& payload) {
  // One left out is one that gets no answer, which its sender reports as unknown.
  if (pending.size() < limits::kPending) pending.push_back(payload);
}

void keepConnected() {
  if (mqtt.connected() || millis() < retryAt) return;
  retryAt = millis() + 2000;
  if (WiFi.status() != WL_CONNECTED || !clockIsSet()) return;
  mqtt.setWill(topic("status").c_str(), "offline", true, 1);
  if (!mqtt.connect(STATION_ID, BROKER_USER, BROKER_PASSWORD)) return;
  mqtt.subscribe(topic("commands"), 1);
  mqtt.publish(topic("status"), "online", true, 1);
  report();
}

void startReading() {
  while (reader.available()) reader.read();
  label = "";
  skip = 0;
  // GM65: read one label now. The module has to be in command-triggered mode, 9600 baud, with a carriage return at the end.
  const uint8_t scan[] = {0x7E, 0x00, 0x08, 0x01, 0x00, 0x02, 0x01, 0xAB, 0xCD};
  reader.write(scan, sizeof scan);
  readsUntil = millis() + limits::kReadLabelMs;
}

// The module first confirms the command, with 02 00 00 01 00 33 31. The last two bytes read as "31", so all seven are left out.
bool labelIsRead() {
  while (reader.available()) {
    const int byte = reader.read();
    if (skip > 0) { skip -= 1; continue; }
    if (byte == 0x02 && label.isEmpty()) { skip = 6; continue; }
    if (byte == '\r') return !label.isEmpty();
    if (isPrintable(byte) && label.length() < 40) label += static_cast<char>(byte);
  }
  return false;
}

void watchPad() {
  if (intake.changed()) {
    onPad = "";
    reading = intake.on();
    if (reading) {
      startReading();
    }
    report();
  }
  if (!reading || !(labelIsRead() || millis() > readsUntil)) return;
  reading = false;
  onPad = label;
  report();
  event("arrived", [](JsonDocument& body) { body["package"] = onPad; });
}

void watchLanes() {
  static const char* lane;
  const bool ship = shipBeam.changed() && shipBeam.on(), inspect = inspectBeam.changed() && inspectBeam.on();
  if (!inTransit.isEmpty() && (ship || inspect)) {
    lane = ship ? "ship" : "inspect";
    event("confirmed", [](JsonDocument& body) { body["package"] = inTransit; body["lane"] = lane; });
    inTransit = "";
    // The gate has nothing left to be open for, and the next package may already be on the pad.
    moveGate("home");
    report();
  }
  if (millis() > transitUntil) inTransit = "";
}

void setup() {
  Serial.begin(115200);
  // The gate goes home before anything else is tried, and so after every restart.
  servo.attach(pins::kServo, 500, 2400);
  moveGate("home");
  for (int pin : {pins::kReady, pins::kWorking, pins::kHold, pins::kFault}) pinMode(pin, OUTPUT);
  for (int pin : {pins::kIntakeBeam, pins::kShipBeam}) pinMode(pin, INPUT);  // These two have no pull-up of their own: 10 kΩ outside
  for (int pin : {pins::kInspectBeam, pins::kOverride}) pinMode(pin, INPUT_PULLUP);
  Wire.begin(pins::kSda, pins::kScl);
  screen.begin(SSD1306_SWITCHCAPVCC, 0x3C);
  setLight("fault");
  show("STATION 1", "CONNECTING");
  reader.begin(9600, SERIAL_8N1, pins::kReaderRx, pins::kReaderTx);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  mqtt.begin(BROKER_HOST, BROKER_PORT, network);
  mqtt.onMessage(received);
  esp_task_wdt_init(limits::kWatchdogSeconds, true);
  esp_task_wdt_add(nullptr);
}

void loop() {
  esp_task_wdt_reset();
  if (gate != "home" && (millis() - closesAt < 0x80000000UL || override_.on())) { moveGate("home"); report(); }
  if (override_.changed()) {
    event("override", [](JsonDocument& body) { body["active"] = override_.on(); });
    report();
  }
  watchPad();
  watchLanes();
  mqtt.loop();
  if (!pending.empty()) { const String command = pending.front(); pending.pop_front(); obey(command); }
  keepConnected();
  if (mqtt.connected() && millis() > reportAt) report();
  delay(5);
}
